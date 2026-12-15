<?php

namespace Exodus4D\Pathfinder\Cron;

use Exodus4D\Pathfinder\Controller\AccessController;
use Exodus4D\Pathfinder\Controller\Api\Rest\SystemThera;
use Exodus4D\Pathfinder\Controller\Api\Rest\SystemTurnur;
use Exodus4D\Pathfinder\Lib\Config;
use Exodus4D\Pathfinder\Model\Pathfinder;

/**
 * region maps: add the signature of each public Thera and Turnur connection (EVE-Scout) to its system
 */
class EveScoutSignatures extends AbstractCron {

    /**
     * description prefix of the signatures added here
     * -> they are removed again once EVE-Scout drops the connection, unless somebody changed them
     */
    const MARKER = 'EVE-Scout: ';

    const SIGNATURE_GROUP_WORMHOLE = 5;

    const CACHE_KEY = 'CACHED_EVE_SCOUT_SIGNATURES_%d';

    const CACHE_TTL = 86400 * 7;

    /**
     * >> php index.php "/cron/syncEveScoutSignatures"
     * @param \Base $f3
     * @throws \Exception
     */
    function syncEveScoutSignatures(\Base $f3) : void {
        $this->logStart(__FUNCTION__, false);
        $added = 0;

        // [PLUGIN.EVE_SCOUT] in plugin.ini, empty -> off
        $config = (array)Config::getPluginConfig('eve_scout', false);
        $regionIds = array_filter(array_map(intval(...), (array)($config['SIGNATURE_REGIONS'] ?? [])));
        $connections = $regionIds ? $this->getConnections() : null;

        // null: EVE-Scout not reachable -> nothing may be removed
        if($connections !== null){
            /** @var Pathfinder\MapModel $mapModel */
            $mapModel = Pathfinder\AbstractPathfinderModel::getNew('MapModel');
            $maps = $mapModel->find(['active = 1 AND regionId IN (' . implode(',', $regionIds) . ')']);
            foreach($maps ? : [] as $map){
                $added += $this->syncMap($f3, $map, $connections);
            }
        }

        $this->logEnd(__FUNCTION__, $added, $added);
    }

    /**
     * @return array<int, mixed>|null
     */
    protected function getConnections() : ?array {
        $thera = (new SystemThera())->getEveScoutConnections();
        $turnur = (new SystemTurnur())->getEveScoutConnections();

        return $thera === null || $turnur === null ? null : array_merge($thera, $turnur);
    }

    /**
     * @param \Base $f3
     * @param Pathfinder\MapModel $map
     * @param array<int, mixed> $connections
     * @return int  added signatures
     * @throws \Exception
     */
    protected function syncMap(\Base $f3, Pathfinder\MapModel $map, array $connections) : int {
        // signatures need a character
        $character = $map->get('createdCharacterId');
        if(!$character){
            return 0;
        }

        $cacheKey = sprintf(self::CACHE_KEY, $map->_id);
        // connections handled before -> a signature deleted by a user is not added again
        $done = (array)($f3->get($cacheKey) ?: []);
        $listed = [];
        $stillDone = [];
        $added = 0;
        $changed = false;

        foreach($connections as $connection){
            $target = $connection['target'];
            $name = strtolower((string)$connection['targetSignature']['name']);
            if(!$name || $target['region']['id'] !== (int)$map->get('regionId')){
                continue;
            }
            $sigId = substr($name, 0, 3);
            $listed[$target['id'] . '_' . $sigId] = true;
            $key = $connection['id'] . '_' . $sigId;

            if(!isset($done[$key])){
                $system = $map->getSystemByCCPId($target['id'], [Pathfinder\AbstractPathfinderModel::getFilter('active', true)]);
                if(!$system){
                    continue;
                }

                $exists = array_filter(
                    $system->getSignatures(),
                    fn(Pathfinder\SystemSignatureModel $signature) => str_starts_with(strtolower($signature->name), $sigId)
                );
                if(!$exists){
                    $signature = $system->getNewSignature();
                    $signature->setData([
                        'name' => $name,
                        'groupId' => self::SIGNATURE_GROUP_WORMHOLE,
                        'typeId' => 0,
                        'description' => self::MARKER . $connection['source']['name'] . ', ' .
                            ($connection['targetSignature']['type']['name'] ?? 'K162'),
                        'connectionType' => $connection['type']
                    ]);
                    $signature->save($character);
                    $system->updateSignaturesHistory($character, 'add');
                    $system->touchMap();
                    $added++;
                    $changed = true;
                }
            }
            $stillDone[$key] = true;
        }

        $f3->set($cacheKey, $stillDone, self::CACHE_TTL);

        if($this->deleteClosed($f3, $map, $character, $listed)){
            $changed = true;
        }

        if($changed){
            /** @var Pathfinder\MapModel $freshMap */
            $freshMap = Pathfinder\AbstractPathfinderModel::getNew('MapModel');
            if($freshMap->getById($map->_id, 0)){
                (new AccessController())->broadcastMap($freshMap, true);
            }
        }

        return $added;
    }

    /**
     * delete untouched signatures (not changed, not linked) of connections EVE-Scout does not list anymore
     * @param \Base $f3
     * @param Pathfinder\MapModel $map
     * @param Pathfinder\CharacterModel $character
     * @param array<string, bool> $listed    "<CCP systemId>_<signature letters>"
     * @return bool     something was deleted
     * @throws \Exception
     */
    protected function deleteClosed(\Base $f3, Pathfinder\MapModel $map, Pathfinder\CharacterModel $character, array $listed) : bool {
        if(!($pfDB = $f3->DB->getDB('PF'))){
            return false;
        }

        $rows = $pfDB->exec(
            'SELECT `sig`.`id`, `sig`.`name`, `sys`.`id` AS `id_system`, `sys`.`systemId` FROM `system_signature` `sig`
                INNER JOIN `system` `sys` ON `sys`.`id` = `sig`.`systemId`
                WHERE `sys`.`mapId` = :mapId AND `sig`.`description` LIKE :marker
                    AND `sig`.`connectionId` IS NULL AND `sig`.`updated` = `sig`.`created`',
            [':mapId' => $map->_id, ':marker' => self::MARKER . '%']
        );

        $deleted = false;
        foreach($rows as $row){
            if(isset($listed[$row['systemId'] . '_' . substr(strtolower($row['name']), 0, 3)])){
                continue;
            }
            /** @var Pathfinder\SystemSignatureModel $signature */
            $signature = Pathfinder\AbstractPathfinderModel::getNew('SystemSignatureModel');
            $signature->getById((int)$row['id']);
            if($signature->delete()){
                /** @var Pathfinder\SystemModel $system */
                $system = Pathfinder\AbstractPathfinderModel::getNew('SystemModel');
                $system->getById((int)$row['id_system'], 0);
                $system->updateSignaturesHistory($character, 'delete');
                $system->touchMap();
                $deleted = true;
            }
        }

        return $deleted;
    }
}
