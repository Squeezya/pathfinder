<?php
/**
 * Rebuild export/csv/system_position2d.csv from CCP's static data export (SDE).
 *
 * The SDE gives each New Eden system a "schematic" 2D position (`position2D` in
 * mapSolarSystems.jsonl). It is the layout of the in-game 2D map, and the region map module
 * (GET /api/rest/Region) draws regions with it. ESI does not provide it, so it is not part of the
 * universe import.
 *
 * Get the SDE (JSON Lines) from https://developers.eveonline.com/static-data and extract
 * mapSolarSystems.jsonl, for example:
 *   curl -L -o sde.zip https://developers.eveonline.com/static-data/eve-online-static-data-latest-jsonl.zip
 *   unzip sde.zip mapSolarSystems.jsonl
 *
 * Run from the pathfinder repo root (no local PHP needed):
 *   docker run --rm -u "$(id -u):$(id -g)" -v "$PWD":/app -v /path/to/sde:/sde -w /app php:8.3-cli \
 *     php export/tools/build_system_position2d.php --source=/sde/mapSolarSystems.jsonl
 *
 * Output: "systemId;x;y" for every k-space system, in light years. y points north (same
 * direction as the 3D z axis), so screen y is -y.
 */

declare(strict_types=1);

const METERS_PER_LIGHT_YEAR = 9460730472580800;

$options = getopt('', ['source:', 'csv:']);
$source = $options['source'] ?? '';
$csvFile = $options['csv'] ?? 'export/csv/system_position2d.csv';

if(!$source || !is_file($source)){
    fwrite(STDERR, "Usage: php export/tools/build_system_position2d.php --source=<mapSolarSystems.jsonl> [--csv=<file>]\n");
    exit(1);
}

$rows = [];
$handle = fopen($source, 'r');
while(($line = fgets($handle)) !== false){
    if(trim($line) === ''){
        continue;
    }
    $system = json_decode($line, true, 512, JSON_THROW_ON_ERROR);
    $systemId = (int)($system['_key'] ?? 0);
    // k-space only (wormhole systems have no stargates and no schematic position)
    if($systemId < 30000000 || $systemId >= 31000000 || !isset($system['position2D'])){
        continue;
    }
    $rows[$systemId] = sprintf(
        '%d;%.4F;%.4F',
        $systemId,
        $system['position2D']['x'] / METERS_PER_LIGHT_YEAR,
        $system['position2D']['y'] / METERS_PER_LIGHT_YEAR
    );
}
fclose($handle);

if(!$rows){
    fwrite(STDERR, "No systems with position2D found in $source\n");
    exit(1);
}

ksort($rows);
file_put_contents($csvFile, "systemId;x;y\n" . implode("\n", $rows) . "\n");
echo sprintf("Wrote %d systems to %s\n", count($rows), $csvFile);
