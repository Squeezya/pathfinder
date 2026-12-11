<?php

namespace Exodus4D\Pathfinder\Controller\Api\Rest;

use Exodus4D\Pathfinder\Lib\Api\CharacterInventoryClient;
use Exodus4D\Pathfinder\Lib\BlueprintPrices;
use Exodus4D\Pathfinder\Model\Pathfinder;
use GuzzleHttp\Exception\GuzzleException;

/**
 * Blueprint copies of the current character in its active ship and at the station or structure it is docked in
 */
class Blueprint extends AbstractRestController {

    const REQUIRED_SCOPES = ['esi-assets.read_assets.v1', 'esi-characters.read_blueprints.v1'];

    const CACHE_KEY_INVENTORY = 'CACHED_CHARACTER_INVENTORY_%d';

    /**
     * @param \Base $f3
     * @throws \Exception
     */
    public function get(\Base $f3) : void {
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
            $this->out($this->getBlueprintData($f3, $character, new CharacterInventoryClient($accessToken)));
        }catch(GuzzleException | \JsonException $e){
            self::getLogger('ERROR')->write('Blueprint ESI request failed: ' . $e->getMessage());
            $this->out(['error' => 'ESI did not answer. Try again in a few minutes.']);
        }
    }

    /**
     * @param \Base $f3
     * @param Pathfinder\CharacterModel $character
     * @param CharacterInventoryClient $client
     * @return array<string, mixed>
     */
    private function getBlueprintData(\Base $f3, Pathfinder\CharacterModel $character, CharacterInventoryClient $client) : array {
        $characterPath = 'characters/' . $character->_id . '/';
        $location = $client->get($characterPath . 'location/');
        $ship = $client->get($characterPath . 'ship/');
        $inventory = $this->getInventory($f3, $character->_id, $client);

        $dockId = (int)($location['station_id'] ?? $location['structure_id'] ?? 0);
        $copies = $this->groupCopies($inventory, (int)$ship['ship_item_id'], $dockId);

        $typeIds = array_values(array_unique(array_merge(
            array_column($copies['ship'], 'typeId'),
            array_column($copies['dock'], 'typeId')
        )));
        $names = $typeIds ? $client->getNames($typeIds) : [];
        $prices = BlueprintPrices::get();

        $addData = fn(array $row) : array => $row + [
            'name'  => $names[$row['typeId']] ?? 'Type ' . $row['typeId'],
            'price' => $prices['prices'][$row['typeId']] ?? null
        ];

        $locations = [[
            'name'          => 'Ship: ' . $ship['ship_name'],
            'blueprints'    => array_map($addData, $copies['ship'])
        ]];

        if($dockId){
            $locations[] = [
                'name'          => $this->getDockName($client, $location),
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
     * @param CharacterInventoryClient $client
     * @return array{assets: array<int, array<string, mixed>>, blueprints: array<int, array<string, mixed>>}
     */
    private function getInventory(\Base $f3, int $characterId, CharacterInventoryClient $client) : array {
        $cacheKey = sprintf(self::CACHE_KEY_INVENTORY, $characterId);

        if(!$f3->exists($cacheKey, $inventory)){
            $assets = $client->getPages('characters/' . $characterId . '/assets/');
            $blueprints = $client->getPages('characters/' . $characterId . '/blueprints/');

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
     * @param CharacterInventoryClient $client
     * @param array<string, mixed> $location ESI character location
     * @return string
     */
    private function getDockName(CharacterInventoryClient $client, array $location) : string {
        try{
            $path = isset($location['station_id']) ?
                'universe/stations/' . $location['station_id'] . '/' :
                'universe/structures/' . $location['structure_id'] . '/';

            return (string)$client->get($path)['name'];
        }catch(GuzzleException){
            return isset($location['station_id']) ? 'Current station' : 'Current structure';
        }
    }
}
