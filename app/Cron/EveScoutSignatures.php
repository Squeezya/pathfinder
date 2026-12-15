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
     * runs a connection has to be missing on EVE-Scout before it counts as closed (one reply can be incomplete)
     */
    const RUNS_UNTIL_CLOSED = 2;

    /**
     * lifetime stages, in the order they come
     */
    const EOL_STAGES = [ConnectionType::WhEol1, ConnectionType::WhEol2, ConnectionType::WhEol3];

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
        $records = (array)($f3->get($cacheKey) ?: []);
        $listed = array_column($connections, null, 'id');
        $closing = [];
        $taken = [];
        $added = 0;
        $changed = false;

        // closed connections first: a new one can take the place of an old one
        foreach($records as $id => $record){
            $hole = $listed[$id] ?? null;
            $name = strtolower((string)($hole['targetSignature']['name'] ?? ''));
            if($hole){
                // another signature ID under the same EVE-Scout id -> replaced
                $closed = $name && $name !== $record['name'];
                $records[$id]['missing'] = 0;
            }else{
                $records[$id]['missing']++;
                $closed = $records[$id]['missing'] >= self::RUNS_UNTIL_CLOSED;
                $closing[] = $record['connectionId'];
            }
            try{
                // false: changed by a user -> keep the record, so it is never taken for untouched
                if($closed && $this->removeHole($map, $character, $record)){
                    unset($records[$id]);
                    $changed = true;
                }
            }catch(\Throwable $e){
                $this->logError($map, $id, $e);
            }
        }
        $f3->set($cacheKey, $records, self::CACHE_TTL);

        foreach($listed as $id => $hole){
            $target = $hole['target'];
            $name = strtolower((string)$hole['targetSignature']['name']);
            if(!preg_match('/^[a-z]{3}-\d{3}$/', $name) || $target['region']['id'] !== (int)$map->get('regionId')){
                continue;
            }

            try{
                $system = $map->getSystemByCCPId($target['id'], [Pathfinder\AbstractPathfinderModel::getFilter('active', true)]);
                if(!$system){
                    // system removed from the map, its connections with it -> add again once it is back
                    unset($records[$id]);
                }elseif(isset($records[$id])){
                    // same signature ID: a replaced one that a user changed keeps its record
                    if(
                        $records[$id]['name'] === $name &&
                        $this->updateLifetime($map, $records[$id], $hole['type'], $hole['estimatedEol'])
                    ){
                        $changed = true;
                    }
                }elseif($record = $this->addHole($map, $system, $character, $hole, $name, $closing, $taken)){
                    $records[$id] = $record;
                    $added++;
                    $changed = true;
                }
            }catch(\Throwable $e){
                $this->logError($map, $id, $e);
            }
            // after each one: an aborted run must not lose what was written
            $f3->set($cacheKey, $records, self::CACHE_TTL);
        }

        if($changed){
            $this->broadcast($map->_id);
        }

        return $added;
    }

    /**
     * @param Pathfinder\MapModel $map
     * @param int $id           EVE-Scout connection
     * @param \Throwable $e
     */
    protected function logError(Pathfinder\MapModel $map, int $id, \Throwable $e) : void {
        error_log(sprintf('EveScoutSignatures map=%d connection=%d %s: %s', $map->_id, $id, $e::class, $e->getMessage()));
    }

    /**
     * add the connection and set wormhole type and "Leads to" on the signature (a new or an already scanned one)
     * @param Pathfinder\MapModel $map
     * @param Pathfinder\SystemModel $system            system of the region
     * @param Pathfinder\CharacterModel $character
     * @param array<string, mixed> $hole                EVE-Scout connection
     * @param string $name                              signature ID in $system
     * @param int[] $closing                            added connections that are about to be removed
     * @param array<int, array{0: int, 1: int}> $taken  map positions of systems added in this run
     * @return array<string, mixed>|null    what was written: "signatureId" and "connectionId" (0: not added here),
     *                                      "link", "typeId", "name", "eol", "missing"; null: nothing written
     * @throws \Exception
     */
    protected function addHole(
        Pathfinder\MapModel $map,
        Pathfinder\SystemModel $system,
        Pathfinder\CharacterModel $character,
        array $hole,
        string $name,
        array $closing,
        array &$taken
    ) : ?array {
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
            return null;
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

        // signatures of this system that are linked already, by connection
        $linked = [];
        foreach($system->getSignatures() as $other){
            $linked[(int)$other->get('connectionId', true)] = true;
        }

        $connection = null;
        foreach($system->getConnections() as $other){
            if(
                $other->scope === ConnectionType::Wh->value &&
                in_array((int)$sourceSystem->_id, [(int)$other->get('source', true), (int)$other->get('target', true)], true) &&
                // taken by another signature (a second hole) or about to be removed -> a new one
                !isset($linked[(int)$other->_id]) &&
                !in_array((int)$other->_id, $closing, true)
            ){
                $connection = $other;
                break;
            }
        }

        $connectionId = 0;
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
            $connectionId = (int)$connection->_id;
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
        $saved = false;
        try{
            $saved = $this->saveSignature($system, $signature, $character, $isNew ? 'add' : 'edit');
        }finally{
            // no connection without its signature, nobody would remove it
            if(!$saved && $connectionId){
                $connection->erase();
            }
        }

        return $saved ? [
            'signatureId' => $isNew ? (int)$signature->_id : 0,
            'connectionId' => $connectionId,
            'link' => (int)$connection->_id,
            'typeId' => (int)$signature->get('typeId'),
            'name' => $name,
            'eol' => $this->getEolStage($hole['type']),
            'missing' => 0
        ] : null;
    }

    /**
     * @param string[] $types   connection types
     * @return int              0: no lifetime stage, else the later the higher
     */
    protected function getEolStage(array $types) : int {
        foreach(self::EOL_STAGES as $index => $stage){
            if(in_array($stage->value, $types)){
                return $index + 1;
            }
        }

        return 0;
    }

    /**
     * move the lifetime stage (EOL) of a connection added here on, when EVE-Scout's stage changes
     * -> only forward: a user may have seen a later one in game
     * -> keep its expiry in step with EVE-Scout's estimate: expiring deletes the linked signatures
     * -> not the mass: that would overwrite what a user saw
     * @param Pathfinder\MapModel $map
     * @param array<string, mixed> $record     addHole(), "eol" is updated
     * @param string[] $types       EVE-Scout connection types
     * @param int|float|null $hoursLeft
     * @return bool
     * @throws \Exception
     */
    protected function updateLifetime(Pathfinder\MapModel $map, array &$record, array $types, int|float|null $hoursLeft) : bool {
        $stage = $this->getEolStage($types);
        $stageChanged = $stage !== $record['eol'];
        $record['eol'] = $stage;

        $connection = $record['connectionId'] ? $map->getConnectionById($record['connectionId']) : null;
        if(!$connection){
            return false;
        }

        $changed = false;
        if($stageChanged && $stage > $this->getEolStage((array)$connection->type)){
            $connection->applyWormholeTypes([self::EOL_STAGES[$stage - 1]->value], []);
            $changed = true;
        }
        if($hoursLeft !== null){
            $lifespan = time() - strtotime($connection->get('created')) + max(1, (int)$hoursLeft) * 3600;
            // EVE-Scout counts whole hours
            if($lifespan > (int)$connection->get('nominalLifespan') + 3600){
                $connection->set('nominalLifespan', $lifespan);
                $changed = true;
            }
        }
        if(!$changed){
            return false;
        }
        $connection->setActivityLogging(false);

        return (bool)$connection->save($map->get('createdCharacterId'));
    }

    /**
     * remove what was added for a connection EVE-Scout does not list anymore
     * -> unless a user changed the added signature
     * -> signatures that were not added here are unlinked, never deleted
     * @param Pathfinder\MapModel $map
     * @param Pathfinder\CharacterModel $character
     * @param array<string, mixed> $record    addHole()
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
                    (int)$signature->get('typeId') !== $record['typeId'] ||
                    (int)$signature->get('groupId') !== self::SIGNATURE_GROUP_WORMHOLE ||
                    strtolower($signature->name) !== $record['name'] ||
                    !empty($signature->description)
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

        if($record['connectionId'] && ($connection = $map->getConnectionById($record['connectionId']))){
            // erasing a connection deletes its signatures -> unlink them first
            /** @var Pathfinder\SystemSignatureModel $signatureModel */
            $signatureModel = Pathfinder\AbstractPathfinderModel::getNew('SystemSignatureModel');
            foreach($signatureModel->find(['connectionId = ?', $record['connectionId']]) ? : [] as $linked){
                $linked->setData(['connectionId' => 0]);
                $linked->setActivityLogging(false);
                $linked->save($character);
            }
            // on region maps this also removes Thera/Turnur, once nothing else leads there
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
        // saved: a failure from here on must not count as "not saved" (the caller would remove the connection)
        try{
            // signatures changed -> clear the cached relation
            $system->reset(false);
            $system->updateSignaturesHistory($character, $action);
            $system->touchMap();
        }catch(\Throwable $e){
            error_log(sprintf('EveScoutSignatures history system=%d %s: %s', $system->_id, $e::class, $e->getMessage()));
        }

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
