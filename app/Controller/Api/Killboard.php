<?php

namespace Exodus4D\Pathfinder\Controller\Api;

use Exodus4D\Pathfinder\Lib\Config;
use Exodus4D\Pathfinder\Lib\EveNames;
use Exodus4D\Pathfinder\Lib\KillmailCache;
use Exodus4D\Pathfinder\Lib\Standings;
use Exodus4D\Pathfinder\Controller;
use Exodus4D\Pathfinder\Lib\KillFeed;
use GuzzleHttp\Client;
use GuzzleHttp\Exception\GuzzleException;

/**
 * Proxy controller for the zKillboard R2Z2 killstream API.
 * Browser fetch() is blocked by CORS on r2z2.zkillboard.com, so we proxy through our own domain.
 * -> logged-in characters only (AccessController): each request can hold a PHP worker for the outbound call
 */
class Killboard extends Controller\AccessController {

    /**
     * player kills of the last 10 minutes per system, collected by the "collectKills" cronjob
     * Route: GET /api/Killboard/recent
     * @param \Base $f3
     */
    public function recent(\Base $f3) : void {
        header('Content-Type: application/json');
        echo json_encode(KillFeed::read(), JSON_FORCE_OBJECT);
    }

    /**
     * contact standings of the current character, used to colour killmail entries
     * Route: GET /api/Killboard/standings
     * @param \Base $f3
     * @throws \Exception
     */
    public function standings(\Base $f3) : void {
        $character = $this->getCharacter();
        header('Content-Type: application/json');
        echo json_encode($character ? Standings::forCharacter($character, $this->getUserAgent()) : []);
    }

    /**
     * names for killmail pilots
     * Route: POST /api/Killboard/names
     * @param \Base $f3
     */
    public function names(\Base $f3) : void {
        $ids = array_map('intval', (array)$f3->get('POST.ids'));
        header('Content-Type: application/json');
        echo json_encode(EveNames::get($ids, $this->getUserAgent()), JSON_FORCE_OBJECT);
    }

    /**
     * killmails which are cached on the server
     * Route: POST /api/Killboard/cached
     * @param \Base $f3
     */
    public function cached(\Base $f3) : void {
        header('Content-Type: application/json');
        // not JSON_FORCE_OBJECT: "attackers" has to stay a list
        echo json_encode((object)KillmailCache::get((array)$f3->get('POST.hashes')));
    }

    /**
     * cache a killmail which a client has loaded from ESI
     * Route: POST /api/Killboard/store
     * @param \Base $f3
     * @throws \Exception
     */
    public function store(\Base $f3) : void {
        if($character = $this->getCharacter()){
            KillmailCache::set(
                $f3->get('POST.hash'),
                json_decode((string)$f3->get('POST.killmail'), true),
                (int)$character->_id,
                (string)$character->name
            );
        }
        $f3->status(204);
    }

    /**
     * Proxy GET https://r2z2.zkillboard.com/ephemeral/sequence.json
     * Cached for 5s to absorb concurrent requests from multiple browser clients.
     * Route: GET /api/Killboard/sequence
     * @param \Base $f3
     */
    public function sequence(\Base $f3) : void {
        $ttl = 5;
        $cacheKey = 'r2z2_sequence';

        if(!$f3->exists($cacheKey, $body)){
            $r2z2Base = Config::getPathfinderData('api.zkillboard_r2z2');
            $client = new Client(['timeout' => 10, 'connect_timeout' => 3]);

            try {
                $response = $client->get($r2z2Base . '/sequence.json', ['http_errors' => false]);
                if($response->getStatusCode() !== 200){
                    $f3->status(502);
                    echo json_encode(['error' => 'R2Z2 sequence unavailable']);
                    return;
                }
                $body = (string)$response->getBody();
                $f3->set($cacheKey, $body, $ttl);
            } catch(\Throwable $e){
                error_log(sprintf('Killboard::sequence %s: %s', $e::class, $e->getMessage()));
                $f3->status(502);
                echo json_encode(['error' => 'R2Z2 request failed']);
                return;
            }
        }

        header('Content-Type: application/json');
        echo $body;
    }

    /**
     * Proxy GET https://r2z2.zkillboard.com/ephemeral/{sequenceId}.json
     * Returns the killmail JSON on 200, or 404 when the sequence is not yet available.
     * Route: GET /api/Killboard/r2z2/@arg1
     * @param \Base $f3
     * @param array<string, mixed> $params
     */
    public function r2z2(\Base $f3, array $params) : void {
        $sequenceId = (int)($params['arg1'] ?? 0);

        if(!$sequenceId){
            $f3->status(400);
            echo json_encode(['error' => 'Invalid sequence ID']);
            return;
        }

        $r2z2Base = Config::getPathfinderData('api.zkillboard_r2z2');
        $client = new Client(['timeout' => 8, 'connect_timeout' => 3]);

        try {
            $response = $client->get($r2z2Base . '/' . $sequenceId . '.json', ['http_errors' => false]);
            $statusCode = $response->getStatusCode();

            if($statusCode === 404){
                $f3->status(204);
                return;
            }

            if($statusCode !== 200){
                $f3->status(502);
                echo json_encode(['error' => 'R2Z2 error ' . $statusCode]);
                return;
            }

            header('Content-Type: application/json');
            echo $body = (string)$response->getBody();

            $data = json_decode($body, true);
            KillmailCache::set($data['zkb']['hash'] ?? null, $data['esi'] ?? null);
        } catch(\Throwable $e){
            error_log(sprintf('Killboard::r2z2 seq=%d %s: %s', $sequenceId, $e::class, $e->getMessage()));
            $f3->status(204);
        }
    }
}
