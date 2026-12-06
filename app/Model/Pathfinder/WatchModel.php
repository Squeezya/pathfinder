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
    const DISCORD_USER_ID_PATTERN = '/^\d{15,22}$/';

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
