<?php

namespace Exodus4D\Pathfinder\Model\Pathfinder;

use DB\SQL\Schema;
use Exodus4D\Pathfinder\Lib\TokenCipher;
use Exodus4D\Pathfinder\Lib\WatchMatcher;

/**
 * a character's wormhole watch rule: criteria + Discord webhook to notify
 */
class WatchModel extends AbstractPathfinderModel {

    const MAX_RULES_PER_CHARACTER = 20;

    /**
     * only Discord webhooks: the URL is user input that the server requests
     */
    const WEBHOOK_URL_PATTERN = '#^https://(?:(?:ptb|canary)\.)?(?:discord|discordapp)\.com/api/(?:v\d+/)?webhooks/\d+/[\w-]+$#';

    /**
     * Discord user id (snowflake)
     */
    const DISCORD_USER_ID_PATTERN = '/^[1-9]\d{14,21}$/';

    /**
     * @var string
     */
    protected $table = 'watch_rule';

    /**
     * @var array<string, mixed>
     */
    protected $fieldConf = [
        'active' => [
            'type' => Schema::DT_BOOL,
            'nullable' => false,
            'default' => 1,
            'index' => true
        ],
        'characterId' => [
            'type' => Schema::DT_INT,
            'index' => true,
            'belongs-to-one' => \Exodus4D\Pathfinder\Model\Pathfinder\CharacterModel::class,
            'constraint' => [
                [
                    'table' => 'character',
                    'on-delete' => 'CASCADE'
                ]
            ]
        ],
        'name' => [
            'type' => Schema::DT_VARCHAR128,
            'nullable' => false,
            'default' => ''
        ],
        // JSON, see WatchMatcher
        'criteria' => [
            'type' => Schema::DT_TEXT
        ],
        // encrypted with TokenCipher, never sent to the client
        'webhookUrl' => [
            'type' => Schema::DT_TEXT
        ],
        // direct message target, needs the bot token (DISCORD_BOT_TOKEN)
        'discordUserId' => [
            'type' => Schema::DT_VARCHAR128,
            'nullable' => true,
            'default' => null
        ],
        // the user proved they own discordUserId (one-time code sent by the bot), see WatchNotifier
        'dmVerified' => [
            'type' => Schema::DT_BOOL,
            'nullable' => false,
            'default' => 0
        ]
    ];

    public static function isValidWebhookUrl(string $url) : bool {
        return (bool)preg_match(self::WEBHOOK_URL_PATTERN, $url);
    }

    public static function isValidDiscordUserId(string $id) : bool {
        return (bool)preg_match(self::DISCORD_USER_ID_PATTERN, $id);
    }

    /**
     * one form of a Discord user id: Discord reads "0123" and "123" as the same user, rate limit keys must too
     */
    public static function normalizeDiscordUserId(string $id) : string {
        return ltrim(trim($id), '0');
    }

    /**
     * run $callback while holding a named MariaDB lock
     * -> the F3 cache has no atomic read-modify-write, parallel requests would share one counter value
     * fails closed: null when the lock is not available, the callback does not run
     */
    public static function withLock(string $name, callable $callback) : mixed {
        $db = self::getNew('WatchModel')->db;
        $lock = 'pf_watch_' . md5($name);
        if(!(int)($db->exec('SELECT GET_LOCK(?, 3) AS acquired', [$lock])[0]['acquired'] ?? 0)){
            return null;
        }
        try {
            return $callback();
        }finally{
            $db->exec('SELECT RELEASE_LOCK(?)', [$lock]);
        }
    }

    public function setWebhookUrl(string $url) : void {
        $this->webhookUrl = TokenCipher::encrypt($url);
    }

    public function getWebhookUrl() : string {
        return TokenCipher::decrypt((string)$this->webhookUrl);
    }

    /**
     * @return array<string, mixed>
     */
    public function getCriteria() : array {
        $criteria = json_decode((string)$this->criteria, true);
        return WatchMatcher::sanitize(is_array($criteria) ? $criteria : []);
    }

    public function setCriteria(array $criteria) : void {
        $this->criteria = json_encode(WatchMatcher::sanitize($criteria));
    }

    /**
     * mark the Discord user id as verified, only while the stored id is still the one that got the code
     * -> plain conditional UPDATE: the model in memory can be stale when the id changes in a parallel request
     */
    public function markDmVerified(string $userId) : bool {
        return (int)$this->db->exec(
            'UPDATE `' . $this->getTable() . '` SET `dmVerified` = 1 WHERE `id` = ? AND `discordUserId` = ?',
            [(int)$this->_id, $userId]
        ) > 0;
    }

    /**
     * plain UPDATE, a stale model would not write dmVerified = 0 when it still holds 0
     */
    public function clearDmVerified() : void {
        $this->db->exec('UPDATE `' . $this->getTable() . '` SET `dmVerified` = 0 WHERE `id` = ?', [(int)$this->_id]);
    }

    /**
     * @return array<string, mixed>
     */
    public function getData() : array {
        $webhook = $this->getWebhookUrl();
        return [
            'id'        => (int)$this->_id,
            'name'      => (string)$this->name,
            'active'    => (bool)$this->active,
            'criteria'  => (object)$this->getCriteria(),
            // enough to recognise the webhook, not enough to use it
            'webhook'   => $webhook === '' ? '' : '…' . substr($webhook, -6),
            'discordUserId' => (string)$this->discordUserId,
            'dmVerified' => (bool)$this->dmVerified
        ];
    }

    /**
     * @return array<int, array<string, mixed>>
     */
    public static function getByCharacter(CharacterModel $character) : array {
        /** @var self $model */
        $model = self::getNew('WatchModel');
        $rules = $model->find(['characterId = ?', $character->_id], ['order' => 'id']);
        return $rules ? array_map(fn(self $rule) => $rule->getData(), iterator_to_array($rules)) : [];
    }

    #[\Override]
    public function hasAccess(CharacterModel $characterModel) : bool {
        return (int)$this->get('characterId', true) === (int)$characterModel->_id;
    }
}
