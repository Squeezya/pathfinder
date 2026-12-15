<?php

namespace Exodus4D\Pathfinder\Cron;

use Exodus4D\Pathfinder\Lib;

class KillFeed extends AbstractCron {

    /**
     * collect recent kills for region maps and killboards (only while somebody looks at one)
     * >> php index.php "/cron/collectKills"
     * @param \Base $f3
     */
    function collectKills(\Base $f3) : void {
        $this->logStart(__FUNCTION__, false);
        $requests = Lib\KillFeed::collect(microtime(true) + 40);
        $this->logEnd(__FUNCTION__, $requests, $requests);
    }
}
