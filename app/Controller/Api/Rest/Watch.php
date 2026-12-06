<?php

namespace Exodus4D\Pathfinder\Controller\Api\Rest;

use Exodus4D\Pathfinder\Lib\WatchNotifier;
use Exodus4D\Pathfinder\Model\Pathfinder;

/**
 * wormhole watch rules of the active character
 */
class Watch extends AbstractRestController {

    #[\Override]
    public function beforeroute(\Base $f3, array $params) : bool {
        if(!WatchNotifier::ENABLED){
            $f3->error(404);
            return false;
        }
        return parent::beforeroute($f3, $params);
    }

    /**
     * list own rules
     * dmEnabled: the server has a Discord bot token, rules can use a Discord user id
     */
    public function get(\Base $f3) : void {
        $character = $this->getCharacter();
        $this->out([
            'rules'     => $character ? Pathfinder\WatchModel::getByCharacter($character) : [],
            'dmEnabled' => WatchNotifier::isDmEnabled()
        ]);
    }

    /**
     * create rule
     */
    public function put(\Base $f3) : void {
        $character = $this->getCharacter();
        if(!$character){
            $this->fail($f3, 401, 'Not logged in');
            return;
        }

        $count = count(Pathfinder\WatchModel::getByCharacter($character));
        if($count >= Pathfinder\WatchModel::MAX_RULES_PER_CHARACTER){
            $this->fail($f3, 400, 'Maximum of ' . Pathfinder\WatchModel::MAX_RULES_PER_CHARACTER . ' rules reached');
            return;
        }

        /** @var Pathfinder\WatchModel $rule */
        $rule = Pathfinder\AbstractPathfinderModel::getNew('WatchModel');
        $rule->characterId = $character;
        $this->saveRule($f3, $rule, $this->getRequestData($f3), true);
    }

    /**
     * update own rule
     */
    public function patch(\Base $f3, array $params) : void {
        if($rule = $this->getOwnRule((int)($params['id'] ?? 0))){
            $data = $this->getRequestData($f3);
            if(array_key_exists('verifyCode', $data)){
                $this->verifyDm($f3, $rule, (string)$data['verifyCode']);
            }elseif(!empty($data['sendCode'])){
                $this->sendCode($f3, $rule);
            }else{
                $this->saveRule($f3, $rule, $data, false);
            }
        }else{
            $this->fail($f3, 404, 'Rule not found');
        }
    }

    public function delete(\Base $f3, array $params) : void {
        $deleted = [];
        if(($rule = $this->getOwnRule((int)($params['id'] ?? 0))) && $rule->erase()){
            $deleted[] = (int)$params['id'];
        }
        $this->out($deleted);
    }

    /**
     * send a test message to the webhook and/or Discord user of a rule
     * results: per target ("webhook", "dm") true or the reason it failed
     */
    public function post(\Base $f3, array $params) : void {
        $rule = $this->getOwnRule((int)($params['id'] ?? 0));
        $this->out(['results' => $rule ? WatchNotifier::sendTest($rule) : (object)[]]);
    }

    /**
     * the owner typed back the code that the bot sent to the Discord user id
     */
    private function verifyDm(\Base $f3, Pathfinder\WatchModel $rule, string $code) : void {
        if(!WatchNotifier::confirmVerification($rule, $code)){
            $this->fail($f3, 400, 'Wrong or expired code');
            return;
        }
        // markDmVerified() wrote the flag with a conditional UPDATE: send the stored state, not this model
        $stored = $this->getOwnRule((int)$rule->_id);
        $this->out($stored ? $stored->getData() : (object)[]);
    }

    /**
     * send a new code
     */
    private function sendCode(\Base $f3, Pathfinder\WatchModel $rule) : void {
        if(!$rule->discordUserId || $rule->dmVerified){
            $this->fail($f3, 400, 'Nothing to verify');
            return;
        }
        $this->out(['verifyError' => WatchNotifier::startVerification($rule)]);
    }

    private function getOwnRule(int $id) : ?Pathfinder\WatchModel {
        $character = $this->getCharacter();
        if($id > 0 && $character){
            /** @var Pathfinder\WatchModel $rule */
            $rule = Pathfinder\AbstractPathfinderModel::getNew('WatchModel');
            $rule->getById($id);
            if(!$rule->dry() && $rule->hasAccess($character)){
                return $rule;
            }
        }
        return null;
    }

    /**
     * @param array<string, mixed> $data
     */
    private function saveRule(\Base $f3, Pathfinder\WatchModel $rule, array $data, bool $isNew) : void {
        if(array_key_exists('name', $data)){
            $rule->name = mb_substr(trim((string)$data['name']), 0, 100);
        }
        if(array_key_exists('active', $data)){
            $rule->active = (bool)$data['active'];
        }
        if(array_key_exists('criteria', $data)){
            $rule->setCriteria((array)$data['criteria']);
        }

        // empty on update: keep the stored webhook
        $webhook = trim((string)($data['webhook'] ?? ''));
        if($webhook !== ''){
            if(!Pathfinder\WatchModel::isValidWebhookUrl($webhook)){
                $this->fail($f3, 400, 'Not a Discord webhook URL');
                return;
            }
            $rule->setWebhookUrl($webhook);
        }

        $sendCode = false;
        $idChanged = false;
        if(array_key_exists('discordUserId', $data)){
            $userId = Pathfinder\WatchModel::normalizeDiscordUserId((string)$data['discordUserId']);
            if($userId !== '' && !WatchNotifier::isDmEnabled()){
                $this->fail($f3, 400, 'Direct messages are not set up on this server');
                return;
            }
            if($userId !== '' && !Pathfinder\WatchModel::isValidDiscordUserId($userId)){
                $this->fail($f3, 400, 'Not a Discord user ID (digits only)');
                return;
            }
            if($userId !== (string)$rule->discordUserId){
                // a new id has to be verified again
                $rule->dmVerified = 0;
                $rule->discordUserId = $userId === '' ? null : $userId;
                $sendCode = $userId !== '';
                $idChanged = true;
            }
        }

        if($rule->getWebhookUrl() === '' && !$rule->discordUserId){
            $this->fail($f3, 400, 'Enter a Discord webhook URL or your Discord user ID');
            return;
        }

        if($isNew && (string)$rule->name === ''){
            $rule->name = 'Wormhole watch';
        }
        if(!$rule->getCriteria()){
            $this->fail($f3, 400, 'Select at least one criterion');
            return;
        }

        if($idChanged && !$isNew){
            // same lock as the code check: a parallel verify can not mark the new id verified
            $saved = Pathfinder\WatchModel::withLock('WATCH_CODE_' . (int)$rule->_id, function() use ($rule) {
                $rule->save();
                $rule->clearDmVerified();
                \Base::instance()->clear('WATCH_CODE_' . (int)$rule->_id);
                return true;
            });
            if(!$saved){
                $this->fail($f3, 503, 'Busy, try again');
                return;
            }
        }else{
            $rule->save();
        }
        $out = $rule->getData();
        if($sendCode){
            // verifyError: null when the code was sent
            $out['verifyError'] = WatchNotifier::startVerification($rule);
        }
        $this->out($out);
    }

    private function fail(\Base $f3, int $code, string $message) : void {
        $f3->status($code);
        $this->out(['error' => $message]);
    }
}
