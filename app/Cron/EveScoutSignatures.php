<?php

namespace Exodus4D\Pathfinder\Cron;

use Exodus4D\Pathfinder\Controller\AccessController;
use Exodus4D\Pathfinder\Controller\Api\Rest\Region;
use Exodus4D\Pathfinder\Controller\Api\Rest\SystemThera;
use Exodus4D\Pathfinder\Controller\Api\Rest\SystemTurnur;
use Exodus4D\Pathfinder\Enum\ConnectionType;
use Exodus4D\Pathfinder\Lib\Config;
use Exodus4D\Pathfinder\Model\Pathfinder;
use Exodus4D\Pathfinder\Model\Universe;

/**
 * region maps: add each public Thera and Turnur connection (EVE-Scout) to the map and set it on the signature
 * of its system (wormhole type and "Leads to")
 */
class EveScoutSignatures extends AbstractCron {

    const SIGNATURE_GROUP_WORMHOLE = 5;

    /**
     * signature "typeId" of the K162 options, see Init.incomingWormholesGeneric in init.js
     */
    const TYPE_ID_K162_THERA = 1000000010;
    const TYPE_ID_K162_LOWSEC = 1000000008;

    const CACHE_KEY = 'CACHED_EVE_SCOUT_HOLES_%d';

    const CACHE_TTL = 86400 * 7;

    /**
     * @var array<string, int>|null     wormhole name => typeId
     */
    private ?array $wormholeTypeIds = null;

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
     * @return int  added holes
     * @throws \Exception
     */
    protected function syncMap(\Base $f3, Pathfinder\MapModel $map, array $connections) : int {
        // everything written to the map needs a character
        $character = $map->get('createdCharacterId');
        if(!$character){
            return 0;
        }

        // handled EVE-Scout connections and what was written for them
        // -> whatever a user deletes is not added again
        $cacheKey = sprintf(self::CACHE_KEY, $map->_id);
        $done = (array)($f3->get($cacheKey) ?: []);
        $records = [];
        $open = [];
        $taken = [];
        $added = 0;
        $changed = false;

        foreach($connections as $hole){
            $target = $hole['target'];
            $name = strtolower((string)$hole['targetSignature']['name']);
            if(!preg_match('/^[a-z]{3}-\d{3}$/', $name) || $target['region']['id'] !== (int)$map->get('regionId')){
                continue;
            }
            $key = $hole['id'] . '_' . substr($name, 0, 3);
            $open[$key] = true;

            $system = $map->getSystemByCCPId($target['id'], [Pathfinder\AbstractPathfinderModel::getFilter('active', true)]);
            if(!$system){
                // system removed from the map -> add the signature again once it is back
                if(isset($done[$key]) && $map->get('persistentSignatures')){
                    $records[$key] = $done[$key];
                }
                continue;
            }

            if(isset($done[$key])){
                $records[$key] = $done[$key];
                if($this->updateLifetime($map, $done[$key]['connectionId'], $hole['type'])){
                    $changed = true;
                }
            }elseif($record = $this->addHole($map, $system, $character, $hole, $name, $taken)){
                $records[$key] = $record;
                if($record['link']){
                    $added++;
                    $changed = true;
                }
            }
        }

        // closed connections
        foreach(array_diff_key($done, $open) as $key => $record){
            if($this->removeHole($map, $character, $record)){
                $changed = true;
            }else{
                // changed by a user -> keep the record, so it is never taken for untouched
                $records[$key] = $record;
            }
        }

        $f3->set($cacheKey, $records, self::CACHE_TTL);

        if($changed){
            $this->broadcast($map->_id);
        }

        return $added;
    }

    /**
     * add the connection and set wormhole type and "Leads to" on the signature (a new or an already scanned one)
     * @param Pathfinder\MapModel $map
     * @param Pathfinder\SystemModel $system            system of the region
     * @param Pathfinder\CharacterModel $character
     * @param array<string, mixed> $hole                EVE-Scout connection
     * @param string $name                              signature ID in $system
     * @param array<int, array{0: int, 1: int}> $taken  map positions of systems added in this run
     * @return array<string, int>|null    what was written: "signatureId" and "connectionId" (0: not added here),
     *                                    "link" (0: nothing to do), "typeId"; null: failed, try again
     * @throws \Exception
     */
    protected function addHole(
        Pathfinder\MapModel $map,
        Pathfinder\SystemModel $system,
        Pathfinder\CharacterModel $character,
        array $hole,
        string $name,
        array &$taken
    ) : ?array {
        $record = ['signatureId' => 0, 'connectionId' => 0, 'link' => 0, 'typeId' => 0];

        $signature = null;
        foreach($system->getSignatures() as $other){
            if(str_starts_with(strtolower($other->name), substr($name, 0, 3))){
                $signature = $other;
                break;
            }
        }
        // scanned as something else, or already linked by a user
        if($signature && (
            !in_array((int)$signature->get('groupId'), [0, self::SIGNATURE_GROUP_WORMHOLE], true) ||
            $signature->get('connectionId', true)
        )){
            return $record;
        }

        $sourceSystem = $map->getSystemByCCPId($hole['source']['id'], [Pathfinder\AbstractPathfinderModel::getFilter('active', true)]);
        if(!$sourceSystem){
            $sourceSystem = $map->getNewSystem($hole['source']['id']);
            $position = Region::getFreePosition($map, $taken);
            $taken[] = [$position['x'], $position['y']];
            $sourceSystem->setData(['position' => $position]);
            if(!$sourceSystem->save($character)){
                return null;
            }
        }

        $connection = null;
        foreach($system->getConnections() as $other){
            if(in_array((int)$sourceSystem->_id, [(int)$other->get('source', true), (int)$other->get('target', true)], true)){
                $connection = $other;
                break;
            }
        }

        if(!$connection){
            $connection = $map->getNewConnection($sourceSystem, $system);
            $connection->scope = ConnectionType::Wh->value;
            $connection->type = $hole['type'];
            // deleted by the "expired connections" job if it stays behind
            if($hole['estimatedEol'] !== null){
                $connection->set('nominalLifespan', max(1, (int)$hole['estimatedEol']) * 3600);
            }
            $connection->setActivityLogging(false);
            if(!$connection->save($character)){
                return null;
            }
            $record['connectionId'] = (int)$connection->_id;
        }else{
            foreach($system->getSignatures() as $other){
                if((int)$other->get('connectionId', true) === (int)$connection->_id){
                    return $record;
                }
            }
        }

        $isNew = !$signature;
        if($isNew){
            $signature = $system->getNewSignature();
            $signature->setData(['name' => $name]);
        }

        // the type is set for the side the hole opens from, this side shows K162
        $typeName = $hole['targetSignature']['type']['name'] ?? 'K162';
        if($typeName === 'K162'){
            $typeId = $hole['source']['id'] === SystemThera::SOURCE_SYSTEM_ID ?
                self::TYPE_ID_K162_THERA : self::TYPE_ID_K162_LOWSEC;
        }else{
            $typeId = $this->getWormholeTypeIds()[$typeName] ?? 0;
        }

        $data = ['groupId' => self::SIGNATURE_GROUP_WORMHOLE, 'connectionId' => (int)$connection->_id];
        if(!(int)$signature->get('typeId')){
            $data['typeId'] = $typeId;
        }
        $signature->setData($data);
        if(!$this->saveSignature($system, $signature, $character, $isNew ? 'add' : 'edit')){
            return null;
        }

        $record['signatureId'] = $isNew ? (int)$signature->_id : 0;
        $record['link'] = (int)$connection->_id;
        $record['typeId'] = (int)$signature->get('typeId');

        return $record;
    }

    /**
     * move the lifetime stage (EOL) of a connection added here on
     * -> not the mass: that would overwrite what a user saw
     * @param Pathfinder\MapModel $map
     * @param int $connectionId     0: not added here
     * @param string[] $types       EVE-Scout connection types
     * @return bool
     * @throws \Exception
     */
    protected function updateLifetime(Pathfinder\MapModel $map, int $connectionId, array $types) : bool {
        $eol = array_values(array_filter($types, fn(string $type) : bool => str_starts_with($type, 'wh_eol')));
        $connection = $eol && $connectionId ? $map->getConnectionById($connectionId) : null;
        if(!$connection || !array_diff($eol, (array)$connection->type)){
            return false;
        }

        $connection->applyWormholeTypes($eol, []);
        $connection->setActivityLogging(false);

        return (bool)$connection->save($map->get('createdCharacterId'));
    }

    /**
     * remove what was added for a connection EVE-Scout does not list anymore
     * -> unless a user changed wormhole type or "Leads to" of the signature
     * @param Pathfinder\MapModel $map
     * @param Pathfinder\CharacterModel $character
     * @param array<string, int> $record    addHole()
     * @return bool     false: keep it
     * @throws \Exception
     */
    protected function removeHole(Pathfinder\MapModel $map, Pathfinder\CharacterModel $character, array $record) : bool {
        if($record['signatureId']){
            /** @var Pathfinder\SystemSignatureModel $signature */
            $signature = Pathfinder\AbstractPathfinderModel::getNew('SystemSignatureModel');
            $signature->getById($record['signatureId']);
            if(!$signature->dry()){
                if(
                    (int)$signature->get('connectionId', true) !== $record['link'] ||
                    (int)$signature->get('typeId') !== $record['typeId']
                ){
                    return false;
                }
                /** @var Pathfinder\SystemModel $system */
                $system = Pathfinder\AbstractPathfinderModel::getNew('SystemModel');
                $system->getById((int)$signature->get('systemId', true), 0);
                $signature->setActivityLogging(false);
                if($signature->delete()){
                    $system->updateSignaturesHistory($character, 'delete');
                    $system->touchMap();
                }
            }
        }

        // also removes a signature linked to it and, if nothing else leads there, Thera/Turnur
        if($record['connectionId'] && ($connection = $map->getConnectionById($record['connectionId']))){
            $connection->setActivityLogging(false);
            $connection->erase();
        }

        return true;
    }

    /**
     * @return array<string, int>   wormhole name => typeId
     * @throws \Exception
     */
    protected function getWormholeTypeIds() : array {
        if($this->wormholeTypeIds === null){
            $this->wormholeTypeIds = [];
            /** @var Universe\GroupModel $group */
            $group = Universe\AbstractUniverseModel::getNew('GroupModel');
            $group->getById(Config::ESI_GROUP_WORMHOLE_ID);
            foreach($group->getTypes(false) as $type){
                /** @var Universe\TypeModel $type */
                $data = $type->getWormholeData();
                $this->wormholeTypeIds[(string)$data->name] = (int)$data->typeId;
            }
        }

        return $this->wormholeTypeIds;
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
