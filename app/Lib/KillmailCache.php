<?php

namespace Exodus4D\Pathfinder\Lib;

/**
 * server side cache of killmails, shared by all users to spare ESI requests
 * -> a killmail never changes. Only the fields the killboard uses are kept
 * -> uploads from clients are trusted. Each one is logged with its uploader, and uploaders can be ignored in plugin.ini:
 *    [PLUGIN.KILLBOARD]
 *    IGNORED_UPLOADERS = <characterId>,<characterId>
 */
class KillmailCache {

    const CACHE_KEY             = 'killmail_';

    const CACHE_TTL             = 60 * 60 * 24 * 30;

    /**
     * the live feed contains every kill in the game, keep it as long as the killboard shows historic kills
     */
    const CACHE_TTL_FEED        = 60 * 60 * 24;

    /**
     * uploads per character and hour, a flooded cache would push out other data
     */
    const MAX_UPLOADS           = 1000;

    const UPLOAD_LOG            = '/history/map/killmail_uploads.log';

    const UPLOAD_LOG_MAX_SIZE   = 5 * 1024 * 1024;

    const MAX_ENTRIES           = 50;

    const MAX_ATTACKERS         = 4000;

    const PILOT_FIELDS          = ['character_id', 'corporation_id', 'alliance_id', 'faction_id', 'ship_type_id'];

    /**
     * @param array<int|string, mixed> $hashes hash per killmail Id
     * @return array<int, array<string, mixed>> cached killmails per killmail Id
     */
    public static function get(array $hashes) : array {
        $f3 = \Base::instance();
        $ignored = self::getIgnoredUploaders();
        $killmails = [];

        foreach(array_slice($hashes, 0, self::MAX_ENTRIES, true) as $killmailId => $hash){
            if(
                ($key = self::getKey((int)$killmailId, $hash)) &&
                $f3->exists($key, $killmail) &&
                !in_array($killmail['uploader'] ?? 0, $ignored)
            ){
                unset($killmail['uploader']);
                $killmails[(int)$killmailId] = $killmail;
            }
        }

        return $killmails;
    }

    /**
     * @param mixed $hash
     * @param mixed $data killmail in ESI format
     * @param int $uploaderId character who sent the data, 0 if the server received it itself (live feed)
     * @param string $uploaderName
     */
    public static function set(mixed $hash, mixed $data, int $uploaderId = 0, string $uploaderName = '') : void {
        $f3 = \Base::instance();
        $killmail = self::filter($data);
        $key = $killmail ? self::getKey($killmail['killmail_id'], $hash) : null;

        if(!$key){
            return;
        }

        if(!$uploaderId){
            $f3->set($key, $killmail, self::CACHE_TTL_FEED);
            return;
        }

        $ignored = self::getIgnoredUploaders();
        // client data only replaces the entry of an ignored uploader
        if(
            in_array($uploaderId, $ignored) ||
            ($f3->exists($key, $existing) && !in_array($existing['uploader'] ?? 0, $ignored))
        ){
            return;
        }

        $countKey = self::CACHE_KEY . 'uploads_' . $uploaderId . '_' . date('YmdH');
        $count = $f3->exists($countKey, $count) ? (int)$count : 0;
        if($count < self::MAX_UPLOADS){
            $f3->set($countKey, $count + 1, 60 * 60);
            $f3->set($key, $killmail + ['uploader' => $uploaderId], self::CACHE_TTL);
            self::logUpload($killmail['killmail_id'], $uploaderId, $uploaderName);
        }
    }

    /**
     * @return int[] characterIds from plugin.ini
     */
    protected static function getIgnoredUploaders() : array {
        return array_map('intval', (array)(Config::getPluginConfig('killboard', false)['IGNORED_UPLOADERS'] ?? []));
    }

    /**
     * @param int $killmailId
     * @param int $uploaderId
     * @param string $uploaderName
     */
    protected static function logUpload(int $killmailId, int $uploaderId, string $uploaderName) : void {
        $file = dirname(__DIR__, 2) . self::UPLOAD_LOG;
        if(is_dir(dirname($file))){
            // keep one older file
            if(is_file($file) && filesize($file) > self::UPLOAD_LOG_MAX_SIZE){
                rename($file, $file . '.1');
            }
            file_put_contents($file, sprintf("%s killmail=%d characterId=%d name=%s\n",
                gmdate('c'), $killmailId, $uploaderId, $uploaderName
            ), FILE_APPEND | LOCK_EX);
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
