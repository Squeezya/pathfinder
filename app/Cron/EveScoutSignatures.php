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

        // handled connections and what was written for them ('id' 0: signature was there already)
        // -> a signature deleted by a user is not added again
        $cacheKey = sprintf(self::CACHE_KEY, $map->_id);
        $done = (array)($f3->get($cacheKey) ?: []);
        $listed = [];
        $open = [];
        $added = 0;
        $changed = false;

        foreach($connections as $connection){
            $target = $connection['target'];
            $name = strtolower((string)$connection['targetSignature']['name']);
            if(!preg_match('/^[a-z]{3}-\d{3}$/', $name) || $target['region']['id'] !== (int)$map->get('regionId')){
                continue;
            }
            $sigId = substr($name, 0, 3);
            $key = $connection['id'] . '_' . $sigId;
            $open[$target['id'] . '_' . $sigId] = true;

            $system = $map->getSystemByCCPId($target['id'], [Pathfinder\AbstractPathfinderModel::getFilter('active', true)]);
            if(!$system){
                // system removed from the map -> add the signature again once it is back
                if(isset($done[$key]) && $map->get('persistentSignatures')){
                    $listed[$key] = $done[$key];
                }
                continue;
            }

            if(!isset($done[$key])){
                $existing = null;
                foreach($system->getSignatures() as $other){
                    if(str_starts_with(strtolower($other->name), $sigId)){
                        $existing = $other;
                        break;
                    }
                }
                // our own signature without a record (cache flushed) is taken over
                $entry = $existing && $this->isOwn($existing) ? $this->getWrittenData($existing) : ['id' => 0];
                if(!$existing){
                    $signature = $system->getNewSignature();
                    $signature->setData([
                        'name' => $name,
                        'groupId' => self::SIGNATURE_GROUP_WORMHOLE,
                        'typeId' => 0,
                        'description' => self::MARKER . $connection['source']['name'] . ', ' .
                            (($connection['targetSignature']['type']['name'] ?? '') ?: 'K162'),
                        'connectionType' => $connection['type']
                    ]);
                    if(!$this->saveSignature($system, $signature, $character, 'add')){
                        continue;
                    }
                    $entry = $this->getWrittenData($signature);
                    $added++;
                    $changed = true;
                }
            }else{
                $entry = $done[$key];
                // lifetime stage (EOL) moves on
                $signature = $entry['id'] ? $system->getSignatureById($entry['id']) : null;
                if($signature && $this->isUntouched($signature, $entry)){
                    $signature->setData(['connectionType' => $connection['type']]);
                    if(
                        $this->getWrittenData($signature)['types'] !== $entry['types'] &&
                        $this->saveSignature($system, $signature, $character, 'edit')
                    ){
                        $entry = $this->getWrittenData($signature);
                        $changed = true;
                    }
                }
            }
            $listed[$key] = $entry;
        }

        // signatures of closed connections
        $records = array_column($done, null, 'id');
        foreach($this->getOwnSignatureIds($f3, $map->_id) as $id => $hole){
            if(isset($open[$hole])){
                continue;
            }
            if($this->deleteSignature($id, $records[$id] ?? null, $character)){
                $changed = true;
            }elseif(isset($records[$id])){
                // changed by a user -> keep the record, so it is never taken for untouched again
                $listed[array_search($records[$id], $done, true)] = $records[$id];
            }
        }

        $f3->set($cacheKey, $listed, self::CACHE_TTL);

        if($changed){
            $this->broadcast($map->_id);
        }

        return $added;
    }

    /**
     * @param Pathfinder\SystemModel $system
     * @param Pathfinder\SystemSignatureModel $signature
     * @param Pathfinder\CharacterModel $character
     * @param string $action
     * @return bool
     * @throws \Exception
     */
    protected function saveSignature(
        Pathfinder\SystemModel $system,
        Pathfinder\SystemSignatureModel $signature,
        Pathfinder\CharacterModel $character,
        string $action
    ) : bool {
        // not the character's own activity
        $signature->setActivityLogging(false);
        if(!$signature->save($character)){
            return false;
        }
        // signatures changed -> clear the cached relation
        $system->reset(false);
        $system->updateSignaturesHistory($character, $action);
        $system->touchMap();

        return true;
    }

    /**
     * signatures on this map with our description and without a connection
     * @param \Base $f3
     * @param int $mapId
     * @return array<int, string>   signature id => "<CCP systemId>_<signature letters>"
     */
    protected function getOwnSignatureIds(\Base $f3, int $mapId) : array {
        if(!($pfDB = $f3->DB->getDB('PF'))){
            return [];
        }

        $rows = $pfDB->exec(
            'SELECT `sig`.`id`, `sig`.`name`, `sys`.`systemId` FROM `system_signature` `sig`
                INNER JOIN `system` `sys` ON `sys`.`id` = `sig`.`systemId`
                WHERE `sys`.`mapId` = :mapId AND `sig`.`description` LIKE :marker AND `sig`.`connectionId` IS NULL',
            [':mapId' => $mapId, ':marker' => self::MARKER . '%']
        );

        $ids = [];
        foreach($rows as $row){
            $ids[(int)$row['id']] = $row['systemId'] . '_' . substr(strtolower($row['name']), 0, 3);
        }

        return $ids;
    }

    /**
     * delete the signature of a connection EVE-Scout does not list anymore, unless somebody changed or linked it
     * @param int $id
     * @param array<string, mixed>|null $entry   getWrittenData(), null: no record
     * @param Pathfinder\CharacterModel $character
     * @return bool
     * @throws \Exception
     */
    protected function deleteSignature(int $id, ?array $entry, Pathfinder\CharacterModel $character) : bool {
        /** @var Pathfinder\SystemSignatureModel $signature */
        $signature = Pathfinder\AbstractPathfinderModel::getNew('SystemSignatureModel');
        $signature->getById($id);
        if($signature->dry() || !($entry ? $this->isUntouched($signature, $entry) : $this->isOwn($signature))){
            return false;
        }

        /** @var Pathfinder\SystemModel $system */
        $system = Pathfinder\AbstractPathfinderModel::getNew('SystemModel');
        $system->getById((int)$signature->get('systemId', true), 0);
        $signature->setActivityLogging(false);
        if(!$signature->delete()){
            return false;
        }
        $system->updateSignaturesHistory($character, 'delete');
        $system->touchMap();

        return true;
    }

    /**
     * the values a user can change (a scan paste without changes keeps them, but not "updated")
     * @param Pathfinder\SystemSignatureModel $signature
     * @return array<string, mixed>
     */
    protected function getWrittenData(Pathfinder\SystemSignatureModel $signature) : array {
        $types = array_values((array)$signature->get('connectionType'));
        sort($types);

        return [
            'id' => (int)$signature->_id,
            'name' => (string)$signature->name,
            'groupId' => (int)$signature->get('groupId'),
            'typeId' => (int)$signature->typeId,
            'description' => (string)$signature->description,
            'types' => $types
        ];
    }

    /**
     * @param Pathfinder\SystemSignatureModel $signature
     * @param array<string, mixed> $entry   getWrittenData()
     * @return bool
     */
    protected function isUntouched(Pathfinder\SystemSignatureModel $signature, array $entry) : bool {
        return !$signature->get('connectionId', true) && $this->getWrittenData($signature) === $entry;
    }

    /**
     * as added here: our description, no type, no connection
     * @param Pathfinder\SystemSignatureModel $signature
     * @return bool
     */
    protected function isOwn(Pathfinder\SystemSignatureModel $signature) : bool {
        $data = $this->getWrittenData($signature);

        return !$signature->get('connectionId', true) && str_starts_with($data['description'], self::MARKER) &&
            $data['groupId'] === self::SIGNATURE_GROUP_WORMHOLE && !$data['typeId'];
    }

    /**
     * send the changed map to all clients
     * @param int $mapId
     * @throws \Exception
     */
    protected function broadcast(int $mapId) : void {
        /** @var Pathfinder\MapModel $map */
        $map = Pathfinder\AbstractPathfinderModel::getNew('MapModel');
        if($map->getById($mapId, 0)){
            // anonymous class: a public method on AccessController would be a URL of every API controller
            (new class extends AccessController {
                public function send(Pathfinder\MapModel $map) : void {
                    $this->broadcastMap($map, true);
                }
            })->send($map);
        }
    }
}
