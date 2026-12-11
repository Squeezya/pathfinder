<?php

namespace Exodus4D\Pathfinder\Cron;

use Exodus4D\Pathfinder\Lib;

class BlueprintPrices extends AbstractCron {

    /**
     * the download and parsing of the contract snapshot take longer than the default
     */
    const MAX_EXECUTION_TIME = 300;

    /**
     * import asking prices of blueprint copies
     * >> php index.php "/cron/importBlueprintPrices"
     * @param \Base $f3
     */
    public function importBlueprintPrices(\Base $f3): void{
        $this->logStart(__FUNCTION__);
        $this->setMaxExecutionTime(self::MAX_EXECUTION_TIME);

        $total = Lib\BlueprintPrices::import(Lib\Config::getUserAgent());

        $this->logEnd(__FUNCTION__, $total, $total, $total);
    }
}
