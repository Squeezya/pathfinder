<?php

namespace Exodus4D\Pathfinder\Lib;

use GuzzleHttp\Client;

/**
 * Player kills of the last 10 minutes from the zKillboard R2Z2 feed (one file per kill, numbered in upload order),
 * collected by a cronjob for the region map kill frames.
 * -> only while somebody asks for kills, else no requests at all
 * -> state in TEMP files: the cronjob (CLI) and web requests do not share the F3 cache keys
 */
class KillFeed {

    /** s: kills (and feed entries) older than this are dropped */
    const MAX_AGE = 600;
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
            $requests = self::readFeed($state, $deadline);
            self::save($state);
        }

        flock($lock, LOCK_UN);
        fclose($lock);

        return $requests;
    }

    /**
     * @param array{head: int, tail: int, complete: bool, updated: int, blockedUntil: int, kills: list<array{int, int}>} $state
     * @param float $deadline
     * @return int    requests made
     */
    private static function readFeed(array &$state, float $deadline) : int {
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

        $add = function(array $entry) use (&$state, $cutoff) : void {
            $systemId = (int)($entry['esi']['solar_system_id'] ?? 0);
            $killTime = (int)strtotime((string)($entry['esi']['killmail_time'] ?? ''));
            if($systemId && $killTime >= $cutoff && empty($entry['zkb']['npc'])){
                $state['kills'][] = [$systemId, $killTime];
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
                $add($entry);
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
                    $add($entry);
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

    private static function path(string $suffix) : string {
        return \Base::instance()->get('TEMP') . 'killfeed.' . $suffix;
    }
}
