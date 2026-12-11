<?php

namespace Exodus4D\Pathfinder\Controller\Api\Rest;

use Exodus4D\Pathfinder\Lib\Api\CharacterInventoryClient;
use Exodus4D\Pathfinder\Lib\BlueprintPrices;
use Exodus4D\Pathfinder\Model\Universe;
use GuzzleHttp\Exception\GuzzleException;

/**
 * Blueprint copies of the current character in its active ship and at the station or structure it is docked in
 */
class Blueprint extends AbstractRestController {

    const REQUIRED_SCOPES = ['esi-assets.read_assets.v1', 'esi-characters.read_blueprints.v1'];

    const CACHE_KEY_INVENTORY = 'CACHED_CHARACTER_INVENTORY_%d';

    const ERROR_ESI = 'ESI did not answer. Try again in a few minutes.';

    /**
     * @param \Base $f3
     * @throws \Exception
     */
    public function get(\Base $f3) : void {
        if(array_diff(self::REQUIRED_SCOPES, self::getScopesByAuthType())){
            // logging in again would not help
            $this->out(['error' => 'Blueprint prices are not enabled on this server: the ESI scopes ' . implode(' and ', self::REQUIRED_SCOPES) . ' are missing.']);
            return;
        }

        $character = $this->getCharacter();

        if(!$character || array_diff(self::REQUIRED_SCOPES, (array)$character->get('esiScopes'))){
            $this->out(['error' => 'Log out and log in again to let Pathfinder read your assets and blueprints.']);
            return;
        }

        if(!is_string($accessToken = $character->getAccessToken())){
            $this->out(['error' => 'Your EVE login has expired. Log in again.']);
            return;
        }

        try{
            $this->out($this->getBlueprintData($f3, $character->_id, $accessToken));
        }catch(GuzzleException | \JsonException $e){
            self::getLogger('ERROR')->write('Blueprint ESI request failed: ' . $e->getMessage());
            $this->out(['error' => self::ERROR_ESI]);
        }
    }

    /**
     * @param \Base $f3
     * @param int $characterId
     * @param string $accessToken
     * @return array<string, mixed>
     */
    private function getBlueprintData(\Base $f3, int $characterId, #[\SensitiveParameter] string $accessToken) : array {
        // both are empty if the request fails
        $location = $f3->ccpClient()->send('getCharacterLocation', $characterId, $accessToken);
        $ship = $f3->ccpClient()->send('getCharacterShip', $characterId, $accessToken)['ship'] ?? [];
        if(empty($location['system']) || empty($ship['id'])){
            return ['error' => self::ERROR_ESI];
        }

        $stationId = (int)($location['station']['id'] ?? 0);
        $dockId = $stationId ?: (int)($location['structure']['id'] ?? 0);
        $inventory = $this->getInventory($f3, $characterId, $accessToken);
        $copies = $this->groupCopies($inventory, (int)$ship['id'], $dockId);

        $typeIds = array_values(array_unique(array_merge(
            array_column($copies['ship'], 'typeId'),
            array_column($copies['dock'], 'typeId')
        )));
        $names = $this->getTypeNames($f3, $typeIds);
        $prices = BlueprintPrices::get();

        $addData = fn(array $row) : array => $row + [
            'name'  => $names[$row['typeId']] ?? 'Type ' . $row['typeId'],
            'price' => $prices['prices'][$row['typeId']] ?? null
        ];

        $locations = [[
            'name'          => 'Ship: ' . $ship['name'],
            'blueprints'    => array_map($addData, $copies['ship'])
        ]];

        if($dockId){
            $locations[] = [
                'name'          => $this->getDockName($dockId, (bool)$stationId, $accessToken),
                'blueprints'    => array_map($addData, $copies['dock'])
            ];
        }

        return [
            'docked'        => (bool)$dockId,
            'locations'     => $locations,
            'pricesUpdated' => $prices['updated'] ?? null
        ];
    }

    /**
     * assets and blueprints, cached as long as ESI would return the same data
     * @param \Base $f3
     * @param int $characterId
     * @param string $accessToken
     * @return array{assets: array<int, array<string, mixed>>, blueprints: array<int, array<string, mixed>>}
     */
    private function getInventory(\Base $f3, int $characterId, #[\SensitiveParameter] string $accessToken) : array {
        $cacheKey = sprintf(self::CACHE_KEY_INVENTORY, $characterId);

        if(!$f3->exists($cacheKey, $inventory)){
            $client = new CharacterInventoryClient($accessToken);
            // asset lists can be large, only keep what groupCopies() reads
            $assets = $client->getPages('characters/' . $characterId . '/assets/',
                ['item_id', 'location_id', 'type_id', 'is_blueprint_copy']);
            $blueprints = $client->getPages('characters/' . $characterId . '/blueprints/',
                ['item_id', 'location_id', 'type_id', 'runs', 'material_efficiency', 'time_efficiency']);

            $inventory = [
                'assets'        => array_column($assets['data'], null, 'item_id'),
                'blueprints'    => array_column($blueprints['data'], null, 'item_id')
            ];

            $ttl = max(60, min($assets['expires'], $blueprints['expires']) - time());
            $f3->set($cacheKey, $inventory, $ttl);
        }

        return $inventory;
    }

    /**
     * blueprint copies in the active ship and at the dock, equal copies combined
     * @param array{assets: array<int, array<string, mixed>>, blueprints: array<int, array<string, mixed>>} $inventory
     * @param int $shipId
     * @param int $dockId 0 if the character is in space
     * @return array{ship: array<int, array<string, mixed>>, dock: array<int, array<string, mixed>>}
     */
    private function groupCopies(array $inventory, int $shipId, int $dockId) : array {
        ['assets' => $assets, 'blueprints' => $blueprints] = $inventory;

        // runs is -1 for originals
        $copies = array_filter($blueprints, fn(array $blueprint) : bool => $blueprint['runs'] > 0);

        // ESI refreshes blueprints and assets separately, so a freshly looted copy
        // can already be an asset but not yet a blueprint. Its runs are unknown.
        $copies += array_filter(
            array_diff_key($assets, $blueprints),
            fn(array $asset) : bool => !empty($asset['is_blueprint_copy'])
        );

        $groups = ['ship' => [], 'dock' => []];
        foreach($copies as $itemId => $copy){
            // walk up through containers and ships until we reach the active ship or the dock
            $locationId = (int)($assets[$itemId]['location_id'] ?? $copy['location_id']);
            for($depth = 0; $depth < 10 && $locationId !== $shipId && isset($assets[$locationId]); $depth++){
                $locationId = (int)$assets[$locationId]['location_id'];
            }

            if($locationId === $shipId){
                $group = 'ship';
            }elseif($dockId && $locationId === $dockId){
                $group = 'dock';
            }else{
                continue;
            }

            $row = [
                'typeId'    => (int)$copy['type_id'],
                'runs'      => $copy['runs'] ?? null,
                'me'        => $copy['material_efficiency'] ?? null,
                'te'        => $copy['time_efficiency'] ?? null
            ];
            $key = implode('_', $row);
            $groups[$group][$key] ??= $row + ['qty' => 0];
            $groups[$group][$key]['qty']++;
        }

        return array_map(array_values(...), $groups);
    }

    /**
     * @param \Base $f3
     * @param int[] $typeIds
     * @return array<int, string> typeId -> name
     */
    private function getTypeNames(\Base $f3, array $typeIds) : array {
        $names = [];
        // ESI accepts 1000 ids per request
        foreach(array_chunk($typeIds, 1000) as $chunk){
            $data = $f3->ccpClient()->send('getUniverseNames', $chunk);
            $names += array_column($data['inventoryType'] ?? [], 'name', 'id');
        }

        return $names;
    }

    /**
     * @param int $dockId
     * @param bool $isStation false for a structure
     * @param string $accessToken
     * @return string
     */
    private function getDockName(int $dockId, bool $isStation, #[\SensitiveParameter] string $accessToken) : string {
        /**
         * @var Universe\StationModel|Universe\StructureModel $model
         */
        $model = Universe\AbstractUniverseModel::getNew($isStation ? 'StationModel' : 'StructureModel');
        $model->loadById($dockId, $accessToken);

        if($model->valid()){
            return (string)$model->name;
        }

        return $isStation ? 'Current station' : 'Current structure';
    }
}
