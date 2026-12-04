<?php

namespace Exodus4D\Pathfinder\Lib;

use Exodus4D\Pathfinder\Model\Pathfinder\CharacterModel;
use GuzzleHttp\Client;
use GuzzleHttp\Exception\ClientException;

/**
 * EVE contact standings as seen by one character
 * -> every contact list is optional: it is only read if the character granted its scope
 */
class Standings {

    const CACHE_KEY             = 'standings_';

    /**
     * ESI caches contacts for 5 minutes
     */
    const CACHE_TTL             = 300;

    /**
     * retry sooner if ESI failed
     */
    const CACHE_TTL_ERROR       = 60;

    const MAX_PAGES             = 20;

    /**
     * standing for the own character, corporation and alliance
     */
    const STANDING_OWN          = 10.0;

    /**
     * @param CharacterModel $character
     * @param string $userAgent
     * @return array{standings: array<int, float>, complete: bool} standing per character/corporation/alliance Id,
     *                                                             "complete" if every granted contact list was read
     */
    public static function forCharacter(CharacterModel $character, string $userAgent) : array {
        $f3 = \Base::instance();
        $corporationId = $character->hasCorporation() ? (int)$character->getCorporation()->_id : 0;
        $allianceId = $character->hasAlliance() ? (int)$character->getAlliance()->_id : 0;
        $scopes = (array)$character->esiScopes;

        // a new corporation, alliance or scope must not be answered from the old result
        $cacheKey = self::CACHE_KEY . $character->_id . '_' . md5(implode(',', [$corporationId, $allianceId, ...$scopes]));

        if($f3->exists($cacheKey, $result)){
            return $result;
        }

        // ordered by priority: later lists overwrite earlier ones
        $lists = [
            'esi-alliances.read_contacts.v1'    => $allianceId ? '/latest/alliances/' . $allianceId . '/contacts/' : null,
            'esi-corporations.read_contacts.v1' => $corporationId ? '/latest/corporations/' . $corporationId . '/contacts/' : null,
            'esi-characters.read_contacts.v1'   => '/latest/characters/' . $character->_id . '/contacts/'
        ];
        $lists = array_filter(array_intersect_key($lists, array_flip($scopes)));

        $standings = [];
        $complete = false;
        $ttl = self::CACHE_TTL;

        if($lists){
            if($accessToken = $character->getAccessToken()){
                $client = new Client([
                    'base_uri' => Config::getEnvironmentData('CCP_ESI_URL'),
                    'timeout' => 8,
                    'connect_timeout' => 3,
                    'headers' => ['Authorization' => 'Bearer ' . $accessToken, 'User-Agent' => $userAgent]
                ]);

                $path = '';
                try {
                    foreach($lists as $path){
                        $standings = array_replace($standings, self::requestContacts($client, $path));
                    }
                    $complete = true;
                } catch(\Throwable $e){
                    // an incomplete merge could show a standing that a missing list overrides
                    $standings = [];
                    error_log(sprintf('Standings %s %s: %s', $path, $e::class, $e->getMessage()));
                    // a refused request (4xx) will not succeed soon
                    $ttl = $e instanceof ClientException ? self::CACHE_TTL : self::CACHE_TTL_ERROR;
                }
            }else{
                $ttl = self::CACHE_TTL_ERROR;
            }
        }

        foreach(array_filter([(int)$character->_id, $corporationId, $allianceId]) as $ownId){
            $standings[$ownId] = self::STANDING_OWN;
        }

        $result = ['standings' => $standings, 'complete' => $complete];
        $f3->set($cacheKey, $result, $ttl);

        return $result;
    }

    /**
     * @param Client $client
     * @param string $path
     * @return array<int, float>
     */
    protected static function requestContacts(Client $client, string $path) : array {
        $contacts = [];
        $page = 1;

        do {
            $response = $client->get($path, ['query' => [
                'datasource' => Config::getEnvironmentData('CCP_ESI_DATASOURCE'),
                'page' => $page
            ]]);

            foreach((array)json_decode((string)$response->getBody(), true) as $contact){
                if(isset($contact['contact_id'], $contact['standing'])){
                    $contacts[(int)$contact['contact_id']] = (float)$contact['standing'];
                }
            }

            $pages = min(self::MAX_PAGES, (int)$response->getHeaderLine('X-Pages'));
        } while(++$page <= $pages);

        return $contacts;
    }
}
