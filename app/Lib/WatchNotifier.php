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
     * the wormhole watch is switched off: no menu entry, the REST endpoint answers 404, signatures are not matched
     * -> set to true and restore the "Wormhole watch" menu button in js/app/page.js to turn it on
     */
    const ENABLED = false;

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

    const DISCORD_API = 'https://discord.com/api/v10';

    /**
     * @var array<int, array{target: array<string, string>, payload: array<string, mixed>}>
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
        if(!self::ENABLED){
            return;
        }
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

            $targets = self::getTargets($rule);
            if(!$targets){
                continue;
            }

            $f3->set($sentKey, 1, self::SENT_TTL);
            $payload = self::buildPayload((string)$rule->name, $facts, $system, $signature);
            foreach($targets as $target){
                self::enqueue($target, $payload);
            }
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
     * Discord bot token, empty if direct messages are not set up
     */
    private static function getBotToken() : string {
        return trim((string)Config::getEnvironmentData('DISCORD_BOT_TOKEN'));
    }

    public static function isDmEnabled() : bool {
        return self::getBotToken() !== '';
    }

    /**
     * where a rule delivers: ['url' => webhook] and/or ['dm' => Discord user id]
     * @return array<int, array<string, string>>
     */
    public static function getTargets(Pathfinder\WatchModel $rule) : array {
        $targets = [];

        $url = $rule->getWebhookUrl();
        if(Pathfinder\WatchModel::isValidWebhookUrl($url)){
            $targets[] = ['url' => $url];
        }

        $userId = (string)$rule->discordUserId;
        // only a verified id: the bot must not DM people on a stranger's say-so
        if(self::isDmEnabled() && $rule->dmVerified && Pathfinder\WatchModel::isValidDiscordUserId($userId)){
            $targets[] = ['dm' => $userId];
        }

        return $targets;
    }

    /**
     * @param array<string, mixed> $payload
     * @param array<string, string> $target
     */
    private static function enqueue(array $target, array $payload) : void {
        if(count(self::$queue) >= self::MAX_MESSAGES){
            return;
        }
        self::$queue[] = ['target' => $target, 'payload' => $payload];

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
            self::deliver($message['target'], $message['payload']);
        }
        self::$queue = [];
    }

    /**
     * @param array<string, string> $target
     * @param array<string, mixed> $payload
     * @return string|null null when delivered, else a short reason that is safe to show the user
     */
    private static function deliver(array $target, array $payload) : ?string {
        return isset($target['dm'])
            ? self::sendDm($target['dm'], $payload)
            : self::sendWebhook($target['url'], $payload);
    }

    /**
     * @param array<string, mixed> $payload
     * @param string[] $headers
     * @return array{code: int, body: string}
     */
    private static function request(string $url, array $payload, array $headers = []) : array {
        $ch = curl_init();
        curl_setopt_array($ch, [
            CURLOPT_URL            => $url,
            CURLOPT_POST           => true,
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_HTTPHEADER     => array_merge(['Content-Type: application/json'], $headers),
            CURLOPT_POSTFIELDS     => json_encode($payload),
            CURLOPT_TIMEOUT        => 5,
            CURLOPT_CONNECTTIMEOUT => 3,
            CURLOPT_FOLLOWLOCATION => false,
            CURLOPT_PROTOCOLS      => CURLPROTO_HTTPS,
        ]);
        $body = curl_exec($ch);
        $code = (int)curl_getinfo($ch, CURLINFO_HTTP_CODE);
        curl_close($ch);

        return ['code' => $code, 'body' => is_string($body) ? $body : ''];
    }

    private static function isOk(int $code) : bool {
        return $code >= 200 && $code < 300;
    }

    /**
     * @param array<string, mixed> $payload
     */
    private static function sendWebhook(string $url, array $payload) : ?string {
        $response = self::request($url, $payload);
        if(self::isOk($response['code'])){
            return null;
        }
        // the URL is a secret, log the status only
        error_log('Wormhole watch webhook failed [HTTP ' . $response['code'] . ']');
        return 'The webhook rejected the message (HTTP ' . $response['code'] . '). Is it deleted?';
    }

    /**
     * direct message through the bot: open the DM channel, then post into it
     * @param array<string, mixed> $payload
     */
    private static function sendDm(string $userId, array $payload) : ?string {
        // Discord asks bots to send an identifying User-Agent
        $headers = ['Authorization: Bot ' . self::getBotToken(), 'User-Agent: DiscordBot (pathfinder-watch, 1)'];

        $channel = self::request(self::DISCORD_API . '/users/@me/channels', ['recipient_id' => $userId], $headers);
        $channelId = (string)(json_decode($channel['body'], true)['id'] ?? '');
        if(!self::isOk($channel['code']) || !ctype_digit($channelId)){
            error_log('Wormhole watch DM channel failed [HTTP ' . $channel['code'] . ']');
            return 'Discord did not accept this user ID (HTTP ' . $channel['code'] . ').';
        }

        $message = self::request(self::DISCORD_API . '/channels/' . $channelId . '/messages', $payload, $headers);
        if(self::isOk($message['code'])){
            return null;
        }

        // 50007: the user is not in a server with the bot, or does not allow DMs from server members
        $discordCode = (int)(json_decode($message['body'], true)['code'] ?? 0);
        error_log('Wormhole watch DM failed [HTTP ' . $message['code'] . ', Discord ' . $discordCode . ']');
        return $discordCode === 50007
            ? 'Discord blocked the DM. Join a server the bot is in and allow direct messages from server members.'
            : 'Discord rejected the DM (HTTP ' . $message['code'] . ').';
    }

    /**
     * fixed window counter in the F3 cache
     * @return bool false when the window already holds $max uses
     */
    private static function allow(string $key, int $max, int $window) : bool {
        return (bool)Pathfinder\WatchModel::withLock($key, function() use ($key, $max, $window) {
            $f3 = \Base::instance();
            $entry = $f3->exists($key, $cached) ? $cached : null;
            if(!is_array($entry) || $entry['until'] <= time()){
                $entry = ['count' => 0, 'until' => time() + $window];
            }
            if($entry['count'] >= $max){
                return false;
            }
            $entry['count']++;
            $f3->set($key, $entry, max(1, $entry['until'] - time()));
            return true;
        });
    }

    private static function hashCode(string $code) : string {
        return hash_hmac('sha256', $code, TokenCipher::deriveSubKey('watch-dm-verify'));
    }

    /**
     * DM a one-time code to the Discord user id of a rule; the owner has to type it back (confirmVerification())
     * @return string|null null when sent, else a reason that is safe to show the user
     */
    public static function startVerification(Pathfinder\WatchModel $rule) : ?string {
        $userId = (string)$rule->discordUserId;
        if(!self::isDmEnabled() || !Pathfinder\WatchModel::isValidDiscordUserId($userId)){
            return 'Direct messages are not set up.';
        }

        // nobody gets spammed through the bot: 1 code a minute per character, 3 an hour per Discord user
        if(
            !self::allow('WATCH_CODE_CHAR_' . (int)$rule->get('characterId', true), 1, 60) ||
            !self::allow('WATCH_CODE_USER_' . $userId, 3, 3600)
        ){
            return 'Too many codes requested. Try again in a few minutes.';
        }

        $code = (string)random_int(100000, 999999);
        \Base::instance()->set('WATCH_CODE_' . (int)$rule->_id, ['hash' => self::hashCode($code), 'userId' => $userId, 'tries' => 0], 600);

        // fixed text: nothing a user typed ends up in a message sent to someone else
        return self::sendDm($userId, [
            'embeds' => [[
                'title'       => 'Pathfinder wormhole watch: verification code',
                'description' => 'Your code is **' . $code . '**. Enter it in Pathfinder to receive alerts here. ' .
                    'If you did not ask for this, ignore this message.',
                'color'       => 0x428bca
            ]],
            'allowed_mentions' => ['parse' => []]
        ]);
    }

    /**
     * check the code the owner typed back
     * -> every attempt counts before the comparison: 5 per code, 20 an hour per character (new codes do not reset it)
     * -> one attempt at a time per rule, so parallel requests cannot share a counter value
     */
    public static function confirmVerification(Pathfinder\WatchModel $rule, string $code) : bool {
        $key = 'WATCH_CODE_' . (int)$rule->_id;
        return (bool)Pathfinder\WatchModel::withLock($key, function() use ($rule, $code, $key) {
            $f3 = \Base::instance();
            if(!$f3->exists($key, $entry) || !is_array($entry) || $entry['userId'] !== (string)$rule->discordUserId){
                return false;
            }
            if(!self::allow('WATCH_VERIFY_CHAR_' . (int)$rule->get('characterId', true), 20, 3600)){
                return false;
            }

            $entry['tries']++;
            if($entry['tries'] > 5){
                $f3->clear($key);
                return false;
            }
            $f3->set($key, $entry, 600);

            if(!hash_equals($entry['hash'], self::hashCode(trim($code)))){
                return false;
            }
            $verified = $rule->markDmVerified($entry['userId']);
            $f3->clear($key);
            return $verified;
        });
    }

    /**
     * send a test message to every target of a rule
     * @return array<string, string|true> per target ("webhook", "dm"): true or the reason it failed
     */
    public static function sendTest(Pathfinder\WatchModel $rule) : array {
        $payload = [
            'embeds' => [[
                'title'       => 'Wormhole watch test: ' . mb_substr((string)$rule->name, 0, 100),
                'description' => 'This works. You will get a message like this when a wormhole matches the rule.',
                'color'       => 0x4f9e4f
            ]],
            'allowed_mentions' => ['parse' => []]
        ];

        $result = [];
        $limited = !self::allow('WATCH_TEST_' . (int)$rule->_id, 1, 30);
        foreach(self::getTargets($rule) as $target){
            $result[isset($target['dm']) ? 'dm' : 'webhook'] = $limited
                ? 'Wait 30 seconds between tests.'
                : (self::deliver($target, $payload) ?? true);
        }
        return $result;
    }
}
