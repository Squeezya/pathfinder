<?php

namespace Exodus4D\Pathfinder\Lib;

use Exodus4D\Pathfinder\Model\Pathfinder;
use Exodus4D\Pathfinder\Model\Universe;

/**
 * Wormhole watch: checks a saved wormhole signature against the watch rules and posts matches to Discord.
 * A failure here must never break saving a signature.
 */
class WatchNotifier {

    /**
     * signature groupId of wormholes
     */
    const SIGNATURE_GROUP_WORMHOLE = 5;

    /**
     * a rule notifies once per signature, the marker has to outlive any wormhole
     */
    const SENT_TTL = 1209600;

    /**
     * max messages sent per request, e.g. a big scan paste
     */
    const MAX_MESSAGES = 20;

    /**
     * @var array<int, array{url: string, payload: array<string, mixed>}>
     */
    private static array $queue = [];

    private static bool $shutdownRegistered = false;

    /**
     * map ids a rule owner can access, per request
     * @var array<int, int[]>
     */
    private static array $mapIdsByCharacter = [];

    /**
     * @param Pathfinder\SystemSignatureModel $signature just inserted/updated
     */
    public static function onSignatureSaved(Pathfinder\SystemSignatureModel $signature) : void {
        try {
            self::process($signature);
        }catch(\Throwable $e){
            error_log('Wormhole watch failed: ' . $e->getMessage());
        }
    }

    private static function process(Pathfinder\SystemSignatureModel $signature) : void {
        if((int)$signature->groupId !== self::SIGNATURE_GROUP_WORMHOLE){
            return;
        }

        /** @var Pathfinder\WatchModel $watchModel */
        $watchModel = Pathfinder\AbstractPathfinderModel::getNew('WatchModel');
        $rules = $watchModel->find(['active = 1']);
        if(!$rules){
            return;
        }

        $system = $signature->get('systemId');
        if(!$system instanceof Pathfinder\SystemModel || $system->dry()){
            return;
        }

        $facts = self::getFacts($signature, $system);
        $f3 = \Base::instance();

        /** @var Pathfinder\WatchModel $rule */
        foreach($rules as $rule){
            $sentKey = 'WATCH_SENT.' . $rule->_id . '.' . $signature->_id;
            if($f3->exists($sentKey)){
                continue;
            }

            $character = $rule->characterId;
            if(
                !$character instanceof Pathfinder\CharacterModel ||
                !self::canReceive($character, (int)$system->get('mapId', true)) ||
                !WatchMatcher::matches($rule->getCriteria(), $facts)
            ){
                continue;
            }

            $url = $rule->getWebhookUrl();
            if(!Pathfinder\WatchModel::isValidWebhookUrl($url)){
                continue;
            }

            $f3->set($sentKey, 1, self::SENT_TTL);
            self::enqueue($url, self::buildPayload((string)$rule->name, $facts, $system, $signature));
        }
    }

    /**
     * the rule owner is not the one saving the signature, so the session based checks (hasAccess(), isAuthorized())
     * would answer for the wrong character when login.session_sharing is on
     * -> check the owner's own corporation, alliance and private maps, and ban/kick state
     */
    private static function canReceive(Pathfinder\CharacterModel $character, int $mapId) : bool {
        if($character->dry() || !is_null($character->banned) || $character->isKicked()){
            return false;
        }

        $characterId = (int)$character->_id;
        if(!isset(self::$mapIdsByCharacter[$characterId])){
            $maps = $character->getPrivateMaps();
            foreach([$character->getAlliance(), $character->getCorporation()] as $owner){
                if($owner){
                    $maps = array_merge($maps, (array)$owner->getMaps());
                }
            }
            self::$mapIdsByCharacter[$characterId] = array_map(fn($map) => (int)$map->_id, $maps);
        }

        return in_array($mapId, self::$mapIdsByCharacter[$characterId], true);
    }

    /**
     * what is known about the wormhole of a signature
     * -> from its wormhole type, and from the system on the other side once a connection is linked
     * @return array<string, mixed>
     */
    private static function getFacts(Pathfinder\SystemSignatureModel $signature, Pathfinder\SystemModel $system) : array {
        $facts = [
            'type' => null, 'class' => null, 'mass' => null,
            'systemName' => null, 'statics' => [], 'effect' => null,
        ];

        if(($typeId = (int)$signature->typeId) > 0){
            /** @var Universe\TypeModel $typeModel */
            $typeModel = Universe\AbstractUniverseModel::getNew('TypeModel');
            $typeModel->getById($typeId);
            if(!$typeModel->dry() && (int)$typeModel->get('groupId', true) === Config::ESI_GROUP_WORMHOLE_ID){
                $wormholeData = $typeModel->getWormholeData();
                $facts['type'] = $wormholeData->name;
                $facts['class'] = $wormholeData->security ?: null;
                $facts['mass'] = WatchMatcher::massSize($wormholeData->massIndividual);
            }
        }

        if($other = self::getConnectedSystem($signature, $system)){
            $facts['systemName'] = $other->name ?: null;
            $facts['statics'] = array_filter((array)$other->statics, 'is_string');
            $facts['effect'] = $other->effect ?: null;
            // the real system beats the class the wormhole type promises
            $facts['class'] = $other->security ?: $facts['class'];
        }

        return $facts;
    }

    /**
     * system on the other end of the linked connection
     */
    private static function getConnectedSystem(Pathfinder\SystemSignatureModel $signature, Pathfinder\SystemModel $system) : ?Pathfinder\SystemModel {
        $connection = $signature->getConnection();
        if(!$connection instanceof Pathfinder\ConnectionModel || $connection->dry()){
            return null;
        }

        foreach([$connection->source, $connection->target] as $end){
            if($end instanceof Pathfinder\SystemModel && !$end->dry() && (int)$end->_id !== (int)$system->_id){
                return $end;
            }
        }
        return null;
    }

    /**
     * @param array<string, mixed> $facts
     * @return array<string, mixed>
     */
    private static function buildPayload(string $ruleName, array $facts, Pathfinder\SystemModel $system, Pathfinder\SystemSignatureModel $signature) : array {
        $map = $system->mapId;
        $leadsTo = $facts['systemName']
            ? $facts['systemName'] . ($facts['class'] ? ' (' . $facts['class'] . ')' : '')
            : ($facts['class'] ?? 'unknown');

        $fields = [
            ['name' => 'Found in', 'value' => ($system->name ?: '?') . ($system->alias ? ' "' . $system->alias . '"' : ''), 'inline' => true],
            ['name' => 'Signature', 'value' => (string)$signature->name, 'inline' => true],
            ['name' => 'Wormhole', 'value' => $facts['type'] ?? 'unknown', 'inline' => true],
            ['name' => 'Leads to', 'value' => $leadsTo, 'inline' => true],
            ['name' => 'Jump mass', 'value' => $facts['mass'] ? strtoupper($facts['mass']) : 'unknown', 'inline' => true],
        ];
        if($facts['statics']){
            $fields[] = ['name' => 'Statics', 'value' => implode(', ', $facts['statics']), 'inline' => true];
        }
        if($facts['effect']){
            $fields[] = ['name' => 'Effect', 'value' => (string)$facts['effect'], 'inline' => true];
        }
        if($map instanceof Pathfinder\MapModel && !$map->dry()){
            $fields[] = ['name' => 'Map', 'value' => (string)$map->name, 'inline' => true];
        }

        foreach($fields as &$field){
            $field['value'] = mb_substr((string)$field['value'], 0, 1000) ?: '-';
        }
        unset($field);

        return [
            'embeds' => [[
                'title'  => 'Wormhole match: ' . mb_substr($ruleName, 0, 100),
                'color'  => 0x428bca,
                'fields' => $fields
            ]],
            // names are user input, never ping
            'allowed_mentions' => ['parse' => []]
        ];
    }

    /**
     * @param array<string, mixed> $payload
     */
    private static function enqueue(string $url, array $payload) : void {
        if(count(self::$queue) >= self::MAX_MESSAGES){
            return;
        }
        self::$queue[] = ['url' => $url, 'payload' => $payload];

        if(!self::$shutdownRegistered){
            self::$shutdownRegistered = true;
            // after the response is sent: a slow webhook must not slow down saving signatures
            register_shutdown_function(self::flush(...));
        }
    }

    private static function flush() : void {
        if(function_exists('fastcgi_finish_request')){
            fastcgi_finish_request();
        }
        foreach(self::$queue as $message){
            self::post($message['url'], $message['payload']);
        }
        self::$queue = [];
    }

    /**
     * @param array<string, mixed> $payload
     */
    public static function post(string $url, array $payload) : bool {
        $ch = curl_init();
        curl_setopt_array($ch, [
            CURLOPT_URL            => $url,
            CURLOPT_POST           => true,
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_HTTPHEADER     => ['Content-Type: application/json'],
            CURLOPT_POSTFIELDS     => json_encode($payload),
            CURLOPT_TIMEOUT        => 5,
            CURLOPT_CONNECTTIMEOUT => 3,
            CURLOPT_FOLLOWLOCATION => false,
            CURLOPT_PROTOCOLS      => CURLPROTO_HTTPS,
        ]);
        curl_exec($ch);
        $httpCode = (int)curl_getinfo($ch, CURLINFO_HTTP_CODE);
        $failed = curl_errno($ch) !== 0 || $httpCode < 200 || $httpCode >= 300;
        curl_close($ch);

        if($failed){
            // the URL is a secret, log the status only
            error_log('Wormhole watch webhook failed [HTTP ' . $httpCode . ']');
        }
        return !$failed;
    }

    public static function sendTest(string $url, string $ruleName) : bool {
        return self::post($url, [
            'embeds' => [[
                'title'       => 'Wormhole watch test: ' . mb_substr($ruleName, 0, 100),
                'description' => 'This webhook works. You will get a message like this when a wormhole matches the rule.',
                'color'       => 0x4f9e4f
            ]],
            'allowed_mentions' => ['parse' => []]
        ]);
    }
}
