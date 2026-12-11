<?php

namespace Exodus4D\Pathfinder\Lib;

use GuzzleHttp\Client;

/**
 * Asking prices of blueprint copies from the public contract snapshot of EVE Ref.
 * Copies can only be sold through contracts, and ESI needs one request per contract to list their items.
 */
class BlueprintPrices {

    const SNAPSHOT_URL = 'https://data.everef.net/public-contracts/public-contracts-latest.v2.tar.bz2';

    /**
     * file in TEMP: the cronjob (CLI) and web requests do not share the F3 cache keys
     */
    const FILE_NAME = 'blueprint_prices.json';

    /**
     * s: old prices stay usable for a day while the download keeps failing
     */
    const MAX_AGE = 86400;

    /**
     * download the current snapshot and store the price of every listed blueprint copy
     * @param string $userAgent
     * @return int number of blueprint types with a price
     */
    public static function import(string $userAgent) : int {
        $tmp = (string)tempnam(sys_get_temp_dir(), 'bpc');
        // PharData detects the compression by the file extension
        $file = $tmp . '.tar.bz2';

        try{
            new Client()->get(self::SNAPSHOT_URL, [
                'sink'      => $file,
                'timeout'   => 120,
                'headers'   => ['User-Agent' => $userAgent]
            ]);

            $snapshot = new \PharData($file);
            $prices = self::parse(
                $snapshot['contracts.csv']->getPathname(),
                $snapshot['contract_items.csv']->getPathname()
            );
            $meta = json_decode((string)file_get_contents($snapshot['meta.json']->getPathname()), true);

            if($prices){
                // rename: readers never see a half written file
                file_put_contents(self::path() . '.new', json_encode([
                    'updated'   => (string)($meta['scrape_end'] ?? ''),
                    'prices'    => $prices
                ], JSON_THROW_ON_ERROR));
                rename(self::path() . '.new', self::path());
            }
        }finally{
            @unlink($file);
            @unlink($tmp);
        }

        return count($prices);
    }

    /**
     * @return array{updated: string, prices: array<int, array{min: float, median: float, count: int}>}|null
     */
    public static function get() : ?array {
        $path = self::path();
        if(!is_file($path) || filemtime($path) < time() - self::MAX_AGE){
            return null;
        }

        /** @var array{updated: string, prices: array<int, array{min: float, median: float, count: int}>}|false $data */
        $data = json_decode((string)file_get_contents($path), true);
        return $data ?: null;
    }

    private static function path() : string {
        return \Base::instance()->get('TEMP') . self::FILE_NAME;
    }

    /**
     * price per run, from item exchange contracts that sell a single blueprint copy and nothing else
     * -> these are asking prices, not sales
     * @param string $contractsFile
     * @param string $itemsFile
     * @return array<int, array{min: float, median: float, count: int}>
     */
    private static function parse(string $contractsFile, string $itemsFile) : array {
        $itemCount = [];
        $copies = [];
        foreach(self::readCsv($itemsFile) as $item){
            $contractId = (int)$item['contract_id'];
            $itemCount[$contractId] = ($itemCount[$contractId] ?? 0) + 1;

            if($item['is_included'] === 'true' && $item['is_blueprint_copy'] === 'true' && (int)$item['runs'] > 0){
                $runs = (int)$item['runs'] * max(1, (int)$item['quantity']);
                $copies[$contractId] = [(int)$item['type_id'], $runs];
            }
        }

        $perRun = [];
        foreach(self::readCsv($contractsFile) as $contract){
            $contractId = (int)$contract['contract_id'];
            $price = (float)$contract['price'];
            if(
                isset($copies[$contractId]) &&
                $itemCount[$contractId] === 1 &&
                $contract['type'] === 'item_exchange' &&
                $price > 0
            ){
                [$typeId, $runs] = $copies[$contractId];
                $perRun[$typeId][] = $price / $runs;
            }
        }

        return array_map(self::summarize(...), $perRun);
    }

    /**
     * @param float[] $prices
     * @return array{min: float, median: float, count: int}
     */
    private static function summarize(array $prices) : array {
        sort($prices);
        $count = count($prices);
        $middle = intdiv($count, 2);

        return [
            'min'       => $prices[0],
            'median'    => $count % 2 ? $prices[$middle] : ($prices[$middle - 1] + $prices[$middle]) / 2,
            'count'     => $count
        ];
    }

    /**
     * @param string $file
     * @return \Generator<array<string|null>> rows keyed by the column names of the header line
     */
    private static function readCsv(string $file) : \Generator {
        if(!$handle = fopen($file, 'r')){
            throw new \RuntimeException('Cannot read ' . $file);
        }

        try{
            $header = fgetcsv($handle, null, ',', '"', '');
            while($header && ($row = fgetcsv($handle, null, ',', '"', ''))){
                if(count($row) === count($header)){
                    yield array_combine(array_map(strval(...), $header), $row);
                }
            }
        }finally{
            fclose($handle);
        }
    }
}
