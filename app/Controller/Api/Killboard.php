<?php

namespace Exodus4D\Pathfinder\Controller\Api;

use Exodus4D\Pathfinder\Lib\EveNames;
use Exodus4D\Pathfinder\Lib\KillmailCache;
use Exodus4D\Pathfinder\Lib\Standings;
use Exodus4D\Pathfinder\Controller;
use Exodus4D\Pathfinder\Lib\KillFeed;

/**
 * Kills from zKillboard, collected by the server (see Lib\KillFeed)
 * -> logged-in characters only (AccessController)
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
     * kills from the collected feed: newer than GET.after, or all kept ones of GET.system
     * Route: GET /api/Killboard/feed
     * @param \Base $f3
     */
    public function feed(\Base $f3) : void {
        $data = KillFeed::entries((int)$f3->get('GET.after'), (int)$f3->get('GET.system'));
        header('Content-Type: application/json');
        // the entries are JSON already
        echo sprintf('{"head":%d,"blocked":%s,"entries":[%s]}',
            $data['head'], $data['blocked'] ? 'true' : 'false', implode(',', $data['entries']));
    }
}
