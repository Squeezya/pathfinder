<?php

namespace Exodus4D\Pathfinder\Controller\Api;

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
