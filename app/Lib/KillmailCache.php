<?php

namespace Exodus4D\Pathfinder\Lib;

/**
 * server side cache of killmails, shared by all users to spare ESI requests
 * -> a killmail never changes. Only the fields the killboard uses are kept
 */
class KillmailCache {

    const CACHE_KEY             = 'killmail_';

    const CACHE_TTL             = 60 * 60 * 24 * 30;

    /**
     * the live feed contains every kill in the game, keep it as long as the killboard shows historic kills
     */
    const CACHE_TTL_FEED        = 60 * 60 * 24;

    const MAX_ENTRIES           = 50;

    const MAX_ATTACKERS         = 4000;

    const PILOT_FIELDS          = ['character_id', 'corporation_id', 'alliance_id', 'faction_id', 'ship_type_id'];

    /**
     * @param array<int|string, mixed> $hashes hash per killmail Id
     * @return array<int, array<string, mixed>> cached killmails per killmail Id
     */
    public static function get(array $hashes) : array {
        $f3 = \Base::instance();
        $killmails = [];

        foreach(array_slice($hashes, 0, self::MAX_ENTRIES, true) as $killmailId => $hash){
            if(($key = self::getKey((int)$killmailId, $hash)) && $f3->exists($key, $killmail)){
                $killmails[(int)$killmailId] = $killmail;
            }
        }

        return $killmails;
    }

    /**
     * @param mixed $hash
     * @param mixed $data killmail in ESI format
     * @param bool $fromFeed data was received by the server itself, not sent by a client
     */
    public static function set(mixed $hash, mixed $data, bool $fromFeed = false) : void {
        $f3 = \Base::instance();
        $killmail = self::filter($data);

        if($killmail && ($key = self::getKey($killmail['killmail_id'], $hash))){
            // client data never replaces an existing entry
            if($fromFeed || !$f3->exists($key)){
                $f3->set($key, $killmail, $fromFeed ? self::CACHE_TTL_FEED : self::CACHE_TTL);
            }
        }
    }

    /**
     * @param int $killmailId
     * @param mixed $hash
     * @return string|null
     */
    protected static function getKey(int $killmailId, mixed $hash) : ?string {
        return ($killmailId > 0 && is_string($hash) && preg_match('/^[0-9a-f]{40}$/', $hash)) ?
            self::CACHE_KEY . $killmailId . '_' . $hash : null;
    }

    /**
     * @param mixed $data
     * @return array<string, mixed>|null null if it is no valid killmail
     */
    protected static function filter(mixed $data) : ?array {
        $time = $data['killmail_time'] ?? null;

        if(
            !is_array($data) ||
            !is_string($time) || !preg_match('/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/', $time) ||
            (int)($data['killmail_id'] ?? 0) <= 0 ||
            (int)($data['solar_system_id'] ?? 0) <= 0 ||
            !is_array($data['victim'] ?? null) ||
            !is_array($data['attackers'] ?? null)
        ){
            return null;
        }

        $filterPilot = function(mixed $pilot) : array {
            $filtered = [];
            foreach(self::PILOT_FIELDS as $field){
                if(($value = (int)($pilot[$field] ?? 0)) > 0){
                    $filtered[$field] = $value;
                }
            }
            if(filter_var($pilot['final_blow'] ?? false, FILTER_VALIDATE_BOOLEAN)){
                $filtered['final_blow'] = true;
            }
            return $filtered;
        };

        return [
            'killmail_id' => (int)$data['killmail_id'],
            'killmail_time' => $time,
            'solar_system_id' => (int)$data['solar_system_id'],
            'victim' => $filterPilot($data['victim']),
            'attackers' => array_map($filterPilot, array_values(array_slice($data['attackers'], 0, self::MAX_ATTACKERS)))
        ];
    }
}
