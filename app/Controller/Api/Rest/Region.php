<?php


namespace Exodus4D\Pathfinder\Controller\Api\Rest;

class Region extends AbstractRestController {

    /**
     * universe data is static (changes only with new SDE imports) -> cache SQL results for a long time
     */
    const CACHE_TTL = 60 * 60 * 12;

    /**
     * max extra systems (other regions) per region request
     */
    const MAX_EXTRA_SYSTEMS = 300;

    /**
     * get region data for the "region map" module
     * -> GET /api/rest/Region            list of all k-space regions
     * -> GET /api/rest/Region/{id}       systems + stargate links of a region
     * -> GET /api/rest/Region?systemId=  same, for the region of a system
     * @param \Base $f3
     * @param array $params
     * @throws \Exception
     */
    public function get(\Base $f3, array $params) : void {
        $requestData = $this->getRequestData($f3);

        // system data for the system modules (system not on the map, never saved)
        if($detailsSystemId = (int)($requestData['systemDetails'] ?? 0)){
            $this->out($this->getSystemDetails($detailsSystemId, (int)($requestData['mapId'] ?? 0)));
            return;
        }

        $regionId = (int)($params['id'] ?? 0);
        $systemId = (int)($requestData['systemId'] ?? 0);
        $data = (object)[];

        if($universeDB = $this->getDB('UNIVERSE')){
            if(!$regionId && $systemId){
                $rows = $universeDB->exec(
                    'SELECT `regionId` FROM `system_neighbour` WHERE `systemId` = :systemId',
                    [':systemId' => $systemId],
                    self::CACHE_TTL
                );
                $regionId = (int)($rows[0]['regionId'] ?? 0);
            }

            if($regionId){
                // map systems in other regions (e.g. allied space): drawn if stargates connect them to the region
                $extraIds = array_slice(array_values(array_unique(array_filter(
                    array_map(intval(...), explode(',', (string)($requestData['extraIds'] ?? ''))),
                    fn(int $id) : bool => $id >= 30000000 && $id < 31000000
                ))), 0, self::MAX_EXTRA_SYSTEMS);
                $data = $this->getRegionData($universeDB, $regionId, $extraIds);
            }elseif(!$systemId){
                $data->regions = array_map(fn(array $row) : array => [
                    'id' => (int)$row['id'],
                    'name' => $row['name']
                ], $universeDB->exec(
                    'SELECT DISTINCT `region`.`id`, `region`.`name` FROM `region`
                        INNER JOIN `system_neighbour` ON `system_neighbour`.`regionId` = `region`.`id`
                        ORDER BY `region`.`name`',
                    null,
                    self::CACHE_TTL
                ));
            }
        }

        $this->out($data);
    }

    /**
     * @param \DB\SQL $universeDB
     * @param int $regionId
     * @param int[] $extraIds   systems of other regions to add (with their stargate links), if connected to the region
     * @return \stdClass
     */
    protected function getRegionData(\DB\SQL $universeDB, int $regionId, array $extraIds = []) : \stdClass {
        $data = (object)[];

        $regionRows = $universeDB->exec(
            'SELECT `id`, `name` FROM `region` WHERE `id` = :regionId',
            [':regionId' => $regionId],
            self::CACHE_TTL
        );
        if(empty($regionRows)){
            return $data;
        }

        $data->id = (int)$regionRows[0]['id'];
        $data->name = $regionRows[0]['name'];

        $columns = '`sn`.`systemId`, `sn`.`systemName`, `sn`.`regionId`, `sn`.`constellationId`, `sn`.`jumpNodes`,
            `sn`.`trueSec`, `s`.`security`, `s`.`x`, `s`.`z`, `c`.`name` AS `constellationName`, `r`.`name` AS `regionName`';
        $joins = 'INNER JOIN `system` `s` ON `s`.`id` = `sn`.`systemId`
            INNER JOIN `constellation` `c` ON `c`.`id` = `sn`.`constellationId`
            INNER JOIN `region` `r` ON `r`.`id` = `sn`.`regionId`';

        $rows = $universeDB->exec(
            "SELECT $columns FROM `system_neighbour` `sn` $joins WHERE `sn`.`regionId` = :regionId",
            [':regionId' => $regionId],
            self::CACHE_TTL
        );

        $systems = [];
        $links = [];
        $borderIds = [];
        foreach($rows as $row){
            $systems[(int)$row['systemId']] = $this->formatSystemRow($row);
        }

        // each stargate link once
        $addLinks = function(int $sourceId, array $targetIds) use (&$links) : void {
            foreach($targetIds as $targetId){
                $links[min($sourceId, $targetId) . '_' . max($sourceId, $targetId)] = [min($sourceId, $targetId), max($sourceId, $targetId)];
            }
        };

        foreach($rows as $row){
            $targetIds = self::getJumpNodeIds($row);
            foreach($targetIds as $targetId){
                if(!isset($systems[$targetId])){
                    $borderIds[$targetId] = $targetId;
                }
            }
            $addLinks((int)$row['systemId'], $targetIds);
        }

        // systems in other regions that are one jump away (region "border")
        if(!empty($borderIds)){
            foreach($this->getSystemRows($universeDB, $columns, $joins, array_values($borderIds), self::CACHE_TTL) as $row){
                $system = $this->formatSystemRow($row);
                $system['border'] = true;
                $systems[$system['id']] = $system;
            }
        }

        // extra systems (other regions): only those connected by stargates to the region (also through each other)
        // -> a chain starts at a border system (next to the region), nothing to add without one
        $extraIds = array_values(array_filter($extraIds, fn(int $id) : bool => empty($systems[$id]) || !empty($systems[$id]['border'])));
        if(array_filter($extraIds, fn(int $id) : bool => !empty($systems[$id]['border']))){
            // not cached: the id list comes from the request (any combination would get its own cache entry)
            $extraRows = [];
            foreach($this->getSystemRows($universeDB, $columns, $joins, $extraIds) as $row){
                $extraRows[(int)$row['systemId']] = [$row, self::getJumpNodeIds($row)];
            }
            do{
                $added = false;
                foreach($extraRows as $extraId => [$row, $targetIds]){
                    if(array_filter($targetIds, fn(int $targetId) : bool => isset($systems[$targetId]) && empty($systems[$targetId]['border']))){
                        $system = $this->formatSystemRow($row);
                        $system['extra'] = true;
                        $systems[$extraId] = $system;
                        $addLinks($extraId, $targetIds);
                        unset($extraRows[$extraId]);
                        $added = true;
                    }
                }
            }while($added);
        }

        // schematic 2D positions (layout of the in-game 2D map, from CCP's SDE)
        $positions2D = self::getPositions2D();
        foreach($systems as $id => $system){
            $systems[$id]['x2d'] = $positions2D[$id][0] ?? null;
            $systems[$id]['y2d'] = $positions2D[$id][1] ?? null;
        }

        $data->systems = array_values($systems);
        $data->links = array_values(array_filter($links, fn(array $link) : bool => isset($systems[$link[0]], $systems[$link[1]])));

        return $data;
    }

    /**
     * data of a k-space system like a map system has it, for a system that is not on the map
     * -> region maps show the system modules (info, killboard, graphs, route) for any system in the region
     * -> unsaved model: id 0, "virtual" flag. Nothing is written to the DB
     * @param int $systemId CCP systemId
     * @param int $mapId
     * @return \stdClass
     * @throws \Exception
     */
    protected function getSystemDetails(int $systemId, int $mapId) : \stdClass {
        $data = (object)[];
        if(
            $systemId >= 30000000 && $systemId < 31000000 &&
            ($activeCharacter = $this->getCharacter()) &&
            ($map = $activeCharacter->getMap($mapId))
        ){
            /**
             * NO ->rel() / save() here, this is an unsaved model
             * @var \Exodus4D\Pathfinder\Model\Pathfinder\SystemModel $system
             */
            $system = \Exodus4D\Pathfinder\Model\Pathfinder\AbstractPathfinderModel::getNew('SystemModel');
            $system->systemId = $systemId;
            $system->mapId = $map;
            $system->statusId = 1; // unknown
            $system->created = $system->updated = date('Y-m-d H:i:s');
            $system->setType();

            if($system->name){
                $data = $system->getData();
                $data->id = 0;
                $data->virtual = true;
                $data->alias = $data->alias ?? '';
            }
        }
        return $data;
    }

    /**
     * region map: put every system of the map's region on the map (missing ones only, inactive ones get reactivated)
     * -> positions: region layout (SDE 2D positions), scaled into the max map size
     * -> region maps do not add systems by location tracking, so the map holds exactly its region
     * @param \Exodus4D\Pathfinder\Model\Pathfinder\MapModel $map
     * @param \Exodus4D\Pathfinder\Model\Pathfinder\CharacterModel $character
     * @param \DB\SQL $universeDB
     * @return int number of added systems
     * @throws \Exception
     */
    public static function addRegionSystems(
        \Exodus4D\Pathfinder\Model\Pathfinder\MapModel $map,
        \Exodus4D\Pathfinder\Model\Pathfinder\CharacterModel $character,
        \DB\SQL $universeDB
    ) : int {
        $regionId = (int)$map->regionId;
        if(!$regionId || $map->dry()){
            return 0;
        }

        $systemIds = array_map(fn(array $row) : int => (int)$row['systemId'], $universeDB->exec(
            'SELECT `systemId` FROM `system_neighbour` WHERE `regionId` = :regionId',
            [':regionId' => $regionId],
            self::CACHE_TTL
        ));

        // systems already on the map (active)
        $existingIds = [];
        foreach($map->getSystemsData() as $systemData){
            $existingIds[(int)$systemData->systemId] = true;
        }
        $missingIds = array_values(array_filter($systemIds, fn(int $id) : bool => !isset($existingIds[$id])));
        if(empty($missingIds)){
            return 0;
        }

        // region layout -> map coordinates (y points north in the SDE -> screen y = -y)
        $positions2D = self::getPositions2D();
        $regionPositions = array_intersect_key($positions2D, array_flip($systemIds));
        $toMap = null;
        if($regionPositions){
            $xs = array_column($regionPositions, 0);
            $ys = array_map(fn(array $p) : float => -$p[1], $regionPositions);
            $minX = min($xs);
            $minY = min($ys);
            $width = max(max($xs) - $minX, 0.0001);
            $height = max(max($ys) - $minY, 0.0001);
            $pad = 20;
            $scale = min((\Exodus4D\Pathfinder\Model\Pathfinder\SystemModel::MAX_POS_X - 2 * $pad) / $width,
                (\Exodus4D\Pathfinder\Model\Pathfinder\SystemModel::MAX_POS_Y - 2 * $pad) / $height);
            $toMap = fn(array $p) : array => [
                'x' => (int)round(($p[0] - $minX) * $scale) + $pad,
                'y' => (int)round((-$p[1] - $minY) * $scale) + $pad
            ];
        }

        $added = 0;
        foreach($missingIds as $systemId){
            $system = $map->getNewSystem($systemId);
            if($toMap && isset($positions2D[$systemId])){
                $system->setData(['position' => $toMap($positions2D[$systemId])]);
            }
            $system->save($character);
            $added++;
        }
        return $added;
    }

    /**
     * free map position for a system that is not part of the region (e.g. a wormhole destination)
     * -> region maps: nobody positions systems by hand. Scan a grid from the right edge (the region layout keeps
     *    its aspect ratio, so there is usually room on the right) for a spot away from all systems
     * @param \Exodus4D\Pathfinder\Model\Pathfinder\MapModel $map
     * @param array<int, array{0: int, 1: int}> $taken  more taken positions (e.g. a system saved right before)
     * @return array{x: int, y: int}
     */
    public static function getFreePosition(\Exodus4D\Pathfinder\Model\Pathfinder\MapModel $map, array $taken = []) : array {
        foreach($map->getSystemsData() as $systemData){
            $taken[] = [(int)$systemData->position->x, (int)$systemData->position->y];
        }

        $maxX = \Exodus4D\Pathfinder\Model\Pathfinder\SystemModel::MAX_POS_X - 130;
        $maxY = \Exodus4D\Pathfinder\Model\Pathfinder\SystemModel::MAX_POS_Y - 40;
        for($x = $maxX; $x >= 20; $x -= 130){
            for($y = 20; $y <= $maxY; $y += 45){
                $free = true;
                foreach($taken as [$takenX, $takenY]){
                    if(abs($takenX - $x) < 125 && abs($takenY - $y) < 42){
                        $free = false;
                        break;
                    }
                }
                if($free){
                    return ['x' => $x, 'y' => $y];
                }
            }
        }
        return ['x' => $maxX, 'y' => 20];
    }

    /**
     * schematic 2D positions by systemId (export/csv/system_position2d.csv, see export/tools/build_system_position2d.php)
     * @return array
     */
    public static function getPositions2D() : array {
        $positions = [];
        $file = \Base::instance()->get('EXPORT') . 'csv/system_position2d.csv';
        if(is_readable($file) && ($handle = fopen($file, 'r'))){
            fgets($handle); // header
            while(($line = fgets($handle)) !== false){
                $parts = explode(';', trim($line));
                if(count($parts) === 3){
                    $positions[(int)$parts[0]] = [(float)$parts[1], (float)$parts[2]];
                }
            }
            fclose($handle);
        }
        return $positions;
    }

    /**
     * system_neighbour rows (with system, constellation, region columns) for systemIds
     * @param \DB\SQL $universeDB
     * @param string $columns
     * @param string $joins
     * @param int[] $systemIds
     * @param int $ttl  query cache, 0: not cached
     * @return array
     */
    protected function getSystemRows(\DB\SQL $universeDB, string $columns, string $joins, array $systemIds, int $ttl = 0) : array {
        $placeholders = [];
        $args = [];
        foreach(array_values($systemIds) as $i => $systemId){
            $placeholders[] = ':id' . $i;
            $args[':id' . $i] = $systemId;
        }
        return $universeDB->exec(
            "SELECT $columns FROM `system_neighbour` `sn` $joins WHERE `sn`.`systemId` IN (" . implode(',', $placeholders) . ")",
            $args,
            $ttl
        );
    }

    /**
     * stargate neighbours of a system_neighbour row
     * @param array $row
     * @return int[]
     */
    protected static function getJumpNodeIds(array $row) : array {
        return array_values(array_filter(array_map(intval(...), explode(':', (string)$row['jumpNodes']))));
    }

    /**
     * @param array $row
     * @return array
     */
    protected function formatSystemRow(array $row) : array {
        return [
            'id' => (int)$row['systemId'],
            'name' => $row['systemName'],
            'security' => $row['security'],
            'trueSec' => round((float)$row['trueSec'], 2),
            'constellation' => ['id' => (int)$row['constellationId'], 'name' => $row['constellationName']],
            'region' => ['id' => (int)$row['regionId'], 'name' => $row['regionName']],
            // EVE coordinates: x = east/west, z = north/south (y is height)
            'x' => (float)$row['x'],
            'z' => (float)$row['z']
        ];
    }
}
