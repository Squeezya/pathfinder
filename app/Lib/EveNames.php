<?php

namespace Exodus4D\Pathfinder\Lib;

use GuzzleHttp\Client;

/**
 * names of EVE characters/corporations/... by Id
 * -> cached on the server and shared by all users, to spare ESI requests
 */
class EveNames {

    const CACHE_KEY             = 'eve_name_';

    /**
     * names (almost) never change
     */
    const CACHE_TTL             = 60 * 60 * 24 * 30;

    const MAX_IDS               = 20;

    /**
     * @param int[] $ids
     * @param string $userAgent
     * @return array<int, string> name per Id, unresolved Ids are missing
     */
    public static function get(array $ids, string $userAgent) : array {
        $f3 = \Base::instance();
        $names = [];
        $missing = [];

        foreach(array_slice(array_unique(array_filter($ids, fn($id) => $id > 0)), 0, self::MAX_IDS) as $id){
            if($f3->exists(self::CACHE_KEY . $id, $name)){
                $names[$id] = $name;
            }else{
                $missing[] = $id;
            }
        }

        if($missing){
            $client = new Client([
                'base_uri' => Config::getEnvironmentData('CCP_ESI_URL'),
                'timeout' => 8,
                'connect_timeout' => 3,
                'headers' => ['User-Agent' => $userAgent]
            ]);

            try {
                $response = $client->post('/latest/universe/names/', [
                    'query' => ['datasource' => Config::getEnvironmentData('CCP_ESI_DATASOURCE')],
                    'json' => $missing
                ]);

                foreach((array)json_decode((string)$response->getBody(), true) as $entry){
                    if(isset($entry['id'], $entry['name'])){
                        $names[(int)$entry['id']] = (string)$entry['name'];
                        $f3->set(self::CACHE_KEY . (int)$entry['id'], (string)$entry['name'], self::CACHE_TTL);
                    }
                }
            } catch(\Throwable $e){
                error_log(sprintf('EveNames %s: %s', $e::class, $e->getMessage()));
            }
        }

        return $names;
    }
}
