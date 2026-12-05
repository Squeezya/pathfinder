<?php

namespace Exodus4D\Pathfinder\Lib;

use GuzzleHttp\Client;

/**
 * Recent kills from the zKillboard R2Z2 feed (one file per kill, numbered in upload order), collected by a cronjob
 * for the region map kill frames and the killboard module. Browsers never ask zKillboard for the feed themselves:
 * it blocks an IP for too many requests.
 * -> only while somebody asks for kills, else no requests at all
 * -> state in TEMP files: the cronjob (CLI) and web requests do not share the F3 cache keys
 */
class KillFeed {

    /** s: kills (and feed entries) older than this are dropped */
    const MAX_AGE = 600;
    /** s: full kills are kept this long for the killboard, its history list is cached up to 1h by zKillboard */
    const ENTRY_AGE = 7200;
    /** most kills returned by one entries() call */
    const MAX_ENTRIES = 100;
    /** s: stop collecting this long after the last read() */
    const WANTED_TTL = 300;
    /** s: pause after zKillboard refused a request (a rate limit ban lasts 1h) */
    const BLOCKED_TTL = 3600;
    /** s: state older than this is not "ready" */
    const STALE_AFTER = 180;
    /** give up after this many missing or failed files in a row */
    const MAX_MISSES = 20;
    /** µs between requests (limit: 15/s per IP, shared with the killboard module proxy) */
    const REQUEST_DELAY = 200000;

    /**
     * collected kills, also marks the feed as wanted
     * @return array{kills: array<int, int[]>, now: int, ready: bool}    kills: systemId => unix times
     */
    public static function read() : array {
        touch(self::path('wanted'));
        $state = self::load();
        $now = time();

        $kills = [];
        foreach($state['kills'] as [$systemId, $killTime]){
            if($now - $killTime < self::MAX_AGE){
                $kills[$systemId][] = $killTime;
            }
        }

        return [
            'kills' => $kills,
            'now'   => $now,
            'ready' => $state['complete'] && $now - $state['updated'] < self::STALE_AFTER
        ];
    }

    /**
     * full kills for the killboard module, also marks the feed as wanted
     * @param int $after       feed number of the last kill the client has, 0: only get the current one
     * @param int $systemId    all kept kills of this system instead
     * @return array{head: int, blocked: bool, entries: list<string>}    entries: JSON per kill, oldest first
     */
    public static function entries(int $after, int $systemId = 0) : array {
        touch(self::path('wanted'));
        $state = self::load();

        $entries = [];
        if($systemId || $after){
            foreach(self::loadEntries() as $number => [$entrySystemId, , $json]){
                if($systemId ? $entrySystemId === $systemId : $number > $after && $number <= $state['head']){
                    $entries[] = $json;
                }
            }
        }

        return [
            'head'    => $state['head'],
            'blocked' => $state['blockedUntil'] > time(),
            'entries' => array_slice($entries, -self::MAX_ENTRIES)
        ];
    }

    /**
     * read new feed entries (and older ones, until MAX_AGE is covered)
     * @param float $deadline    unix time to stop at, the next run continues
     * @return int               requests made
     */
    public static function collect(float $deadline) : int {
        clearstatcache();
        $wanted = self::path('wanted');
        if(!is_file($wanted) || time() - (int)filemtime($wanted) > self::WANTED_TTL){
            return 0;
        }

        $lock = fopen(self::path('lock'), 'c');
        if(!$lock || !flock($lock, LOCK_EX | LOCK_NB)){
            return 0;
        }

        $state = self::load();
        $requests = 0;
        if($state['blockedUntil'] <= time()){
            // too old to continue from: start again at the head of the feed
            if(time() - $state['updated'] > self::MAX_AGE){
                $state = self::emptyState();
            }
            $entries = [];
            $requests = self::readFeed($state, $deadline, $entries);
            // before the state: "head" must not point past the saved entries
            self::saveEntries($entries);
            self::save($state);
        }

        flock($lock, LOCK_UN);
        fclose($lock);

        return $requests;
    }

    /**
     * @param array{head: int, tail: int, complete: bool, updated: int, blockedUntil: int, kills: list<array{int, int}>} $state
     * @param float $deadline
     * @param array<int, array{int, int, string}> $entries    collects the full kills, see loadEntries()
     * @return int    requests made
     */
    private static function readFeed(array &$state, float $deadline, array &$entries) : int {
        $base = Config::getPathfinderData('api.zkillboard_r2z2');
        $client = new Client(['timeout' => 8, 'connect_timeout' => 3, 'http_errors' => false,
            'headers' => ['User-Agent' => 'Pathfinder kill feed']]);
        $requests = 0;
        $cutoff = time() - self::MAX_AGE;

        // JSON body, null: not found (yet), false: failed
        $get = function(string $file) use ($client, $base, &$state, &$requests) : array|false|null {
            if($requests++){
                usleep(self::REQUEST_DELAY);
            }
            try {
                $response = $client->get($base . '/' . $file . '.json');
            } catch(\GuzzleHttp\Exception\GuzzleException $e){
                self::log($e->getMessage());
                return false;
            }
            $status = $response->getStatusCode();
            if($status === 403 || $status === 429){
                $state['blockedUntil'] = time() + self::BLOCKED_TTL;
                throw new \RuntimeException('zKillboard refused the request: ' . $status);
            }
            if($status === 404){
                return null;
            }
            $body = $status === 200 ? json_decode((string)$response->getBody(), true) : null;
            if(!is_array($body)){
                self::log('zKillboard R2Z2 error ' . $status . ' for ' . $file);
                return false;
            }
            return $body;
        };

        $add = function(int $number, array $entry) use (&$state, &$entries, $cutoff) : void {
            $systemId = (int)($entry['esi']['solar_system_id'] ?? 0);
            $killTime = (int)strtotime((string)($entry['esi']['killmail_time'] ?? ''));
            if($systemId && $killTime >= $cutoff && empty($entry['zkb']['npc'])){
                $state['kills'][] = [$systemId, $killTime];
            }
            if($systemId && $killTime >= time() - self::ENTRY_AGE){
                $json = json_encode(array_intersect_key($entry, ['killmail_id' => 0, 'zkb' => 0, 'esi' => 0]));
                if($json){
                    $entries[$number] = [$systemId, $killTime, $json];
                }
            }
        };

        try {
            $sequence = $get('sequence');
            $pointer = (int)(is_array($sequence) ? ($sequence['sequence'] ?? 0) : 0);
            if(!$pointer){
                throw new \RuntimeException('zKillboard R2Z2 sequence unavailable');
            }
            if(!$state['head']){
                $state['head'] = $pointer - 1;
                $state['tail'] = $pointer;
            }

            // new entries, up to the end of the feed
            // -> "updated" only when the end is reached: until then the newest kills are missing
            $misses = 0;
            while(microtime(true) < $deadline){
                $entry = $get((string)($state['head'] + 1));
                if(!is_array($entry)){
                    // below the pointer: a gap or a broken file, skip it
                    if($state['head'] + 1 < $pointer && ++$misses < self::MAX_MISSES){
                        $state['head']++;
                        continue;
                    }
                    if($entry === null && $state['head'] + 1 >= $pointer){
                        $state['updated'] = time();
                    }
                    break;
                }
                $misses = 0;
                $add($state['head'] + 1, $entry);
                $state['head']++;
            }

            // older entries: a kill of the last MAX_AGE seconds was also uploaded within that time
            $misses = 0;
            while(!$state['complete'] && $misses < self::MAX_MISSES && microtime(true) < $deadline){
                $entry = $get((string)($state['tail'] - 1));
                if($entry === false && $misses){
                    // failed again: try this file again in the next run
                    break;
                }
                $state['tail']--;
                if(is_array($entry)){
                    $misses = 0;
                    $add($state['tail'], $entry);
                    $uploaded = (int)($entry['uploaded_at'] ?? 0);
                    $state['complete'] = $uploaded > 0 && $uploaded < $cutoff;
                }else{
                    $misses++;
                }
            }
            // nothing but missing files further back: the end of the kept feed
            $state['complete'] = $state['complete'] || $misses >= self::MAX_MISSES;
        } catch(\Throwable $e){
            self::log($e->getMessage());
        }

        $state['kills'] = array_values(array_filter($state['kills'], fn(array $kill) => $kill[1] >= $cutoff));

        return $requests;
    }

    /**
     * -> logs/killfeed.log: the output of the cron process is discarded
     * @param string $message
     */
    private static function log(string $message) : void {
        (new \Log('killfeed.log'))->write($message);
    }

    /**
     * @return array{head: int, tail: int, complete: bool, updated: int, blockedUntil: int, kills: list<array{int, int}>}
     */
    private static function emptyState() : array {
        return ['head' => 0, 'tail' => 0, 'complete' => false, 'updated' => 0, 'blockedUntil' => 0, 'kills' => []];
    }

    /**
     * @return array{head: int, tail: int, complete: bool, updated: int, blockedUntil: int, kills: list<array{int, int}>}
     */
    private static function load() : array {
        $path = self::path('json');
        $state = is_file($path) ? json_decode((string)file_get_contents($path), true) : null;
        return array_merge(self::emptyState(), is_array($state) ? $state : []);
    }

    /**
     * @param array<string, mixed> $state
     */
    private static function save(array $state) : void {
        // rename: readers never see a half written file
        $temp = self::path('json.new');
        file_put_contents($temp, json_encode($state));
        rename($temp, self::path('json'));
    }

    /**
     * one line per kill: feed number, systemId, kill time, JSON
     * @return array<int, array{int, int, string}>    feed number => [systemId, kill time, JSON], ascending
     */
    private static function loadEntries() : array {
        $path = self::path('entries');
        $entries = [];
        foreach(is_file($path) ? (file($path, FILE_IGNORE_NEW_LINES) ?: []) : [] as $line){
            [$number, $systemId, $killTime, $json] = explode("\t", $line, 4);
            $entries[(int)$number] = [(int)$systemId, (int)$killTime, $json];
        }
        return $entries;
    }

    /**
     * @param array<int, array{int, int, string}> $new
     */
    private static function saveEntries(array $new) : void {
        $entries = $new + self::loadEntries();
        ksort($entries);
        $lines = '';
        foreach($entries as $number => [$systemId, $killTime, $json]){
            if($killTime >= time() - self::ENTRY_AGE){
                $lines .= $number . "\t" . $systemId . "\t" . $killTime . "\t" . $json . "\n";
            }
        }
        $temp = self::path('entries.new');
        file_put_contents($temp, $lines);
        rename($temp, self::path('entries'));
    }

    private static function path(string $suffix) : string {
        return \Base::instance()->get('TEMP') . 'killfeed.' . $suffix;
    }
}
