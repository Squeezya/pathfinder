<?php

namespace Exodus4D\Pathfinder\Lib;

use Exodus4D\Pathfinder\Model\Pathfinder\CharacterModel;
use GuzzleHttp\Client;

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
     * @return array<int, float> standing per character/corporation/alliance Id
     */
    public static function forCharacter(CharacterModel $character) : array {
        $f3 = \Base::instance();
        $cacheKey = self::CACHE_KEY . $character->_id;

        if($f3->exists($cacheKey, $standings)){
            return $standings;
        }

        $corporationId = $character->hasCorporation() ? (int)$character->getCorporation()->_id : 0;
        $allianceId = $character->hasAlliance() ? (int)$character->getAlliance()->_id : 0;
        $scopes = (array)$character->esiScopes;

        // ordered by priority: later lists overwrite earlier ones
        $lists = [
            'esi-alliances.read_contacts.v1'    => $allianceId ? '/latest/alliances/' . $allianceId . '/contacts/' : null,
            'esi-corporations.read_contacts.v1' => $corporationId ? '/latest/corporations/' . $corporationId . '/contacts/' : null,
            'esi-characters.read_contacts.v1'   => '/latest/characters/' . $character->_id . '/contacts/'
        ];
        $lists = array_filter(array_intersect_key($lists, array_flip($scopes)));

        $standings = [];
        $ttl = self::CACHE_TTL;

        if($lists){
            if($accessToken = $character->getAccessToken()){
                $client = new Client([
                    'base_uri' => Config::getEnvironmentData('CCP_ESI_URL'),
                    'timeout' => 8,
                    'connect_timeout' => 3,
                    'headers' => ['Authorization' => 'Bearer ' . $accessToken]
                ]);

                foreach($lists as $path){
                    try {
                        $standings = array_replace($standings, self::requestContacts($client, $path));
                    } catch(\Throwable $e){
                        error_log(sprintf('Standings %s %s: %s', $path, $e::class, $e->getMessage()));
                        $ttl = self::CACHE_TTL_ERROR;
                    }
                }
            }else{
                $ttl = self::CACHE_TTL_ERROR;
            }
        }

        foreach(array_filter([(int)$character->_id, $corporationId, $allianceId]) as $ownId){
            $standings[$ownId] = self::STANDING_OWN;
        }

        $f3->set($cacheKey, $standings, $ttl);

        return $standings;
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
