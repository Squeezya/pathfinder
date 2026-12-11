<?php

namespace Exodus4D\Pathfinder\Lib\Api;

use Exodus4D\Pathfinder\Lib\Config;
use GuzzleHttp\Client;
use GuzzleHttp\Pool;
use GuzzleHttp\Psr7\Request;
use Psr\Http\Message\ResponseInterface;

/**
 * ESI requests for one character that the pathfinder_esi package does not provide
 * (assets, blueprints). All methods throw on HTTP errors.
 */
class CharacterInventoryClient {

    /**
     * ESI returns assets and blueprints in pages
     */
    const CONCURRENT_PAGES = 5;

    private readonly Client $client;

    private readonly string $datasource;

    public function __construct(#[\SensitiveParameter] string $accessToken){
        $this->datasource = (string)Config::getEnvironmentData('CCP_ESI_DATASOURCE');
        $this->client = new Client([
            'base_uri'          => rtrim((string)Config::getEnvironmentData('CCP_ESI_URL'), '/') . '/latest/',
            'connect_timeout'   => 3,
            'timeout'           => 10,
            'headers'           => [
                'Authorization'     => 'Bearer ' . $accessToken,
                'User-Agent'        => Config::getUserAgent()
            ]
        ]);
    }

    /**
     * @param string $path
     * @return array<mixed>
     */
    public function get(string $path) : array {
        return $this->decode($this->client->get($path, ['query' => ['datasource' => $this->datasource]]));
    }

    /**
     * all pages of a paginated endpoint
     * @param string $path
     * @return array{data: array<int, array<string, mixed>>, expires: int}
     */
    public function getPages(string $path) : array {
        $response = $this->client->get($path, ['query' => ['datasource' => $this->datasource, 'page' => 1]]);
        $data = $this->decode($response);
        $expires = (int)strtotime($response->getHeaderLine('Expires'));
        $pages = (int)($response->getHeaderLine('X-Pages') ?: 1);

        if($pages > 1){
            $requests = function() use ($path, $pages) : \Generator {
                for($page = 2; $page <= $pages; $page++){
                    $query = http_build_query(['datasource' => $this->datasource, 'page' => $page]);
                    yield new Request('GET', $path . '?' . $query);
                }
            };

            new Pool($this->client, $requests(), [
                'concurrency'   => self::CONCURRENT_PAGES,
                'fulfilled'     => function(ResponseInterface $response) use (&$data) : void {
                    array_push($data, ...$this->decode($response));
                },
                'rejected'      => function(\Throwable $reason) : void {
                    throw $reason;
                }
            ])->promise()->wait();
        }

        return ['data' => $data, 'expires' => $expires];
    }

    /**
     * @param int[] $ids
     * @return array<int, string> id -> name
     */
    public function getNames(array $ids) : array {
        $names = [];
        foreach(array_chunk($ids, 1000) as $chunk){
            $response = $this->client->post('universe/names/', [
                'query'     => ['datasource' => $this->datasource],
                'json'      => $chunk
            ]);
            $names += array_column($this->decode($response), 'name', 'id');
        }

        return $names;
    }

    /**
     * @param ResponseInterface $response
     * @return array<mixed>
     */
    private function decode(ResponseInterface $response) : array {
        return (array)json_decode((string)$response->getBody(), true, 512, JSON_THROW_ON_ERROR);
    }
}
