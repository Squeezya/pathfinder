<?php

namespace Exodus4D\Pathfinder\Lib;

use Exodus4D\Pathfinder\Model\Pathfinder\ConnectionModel;

/**
 * Wormhole watch rules: criteria cleanup and matching against what is known about a wormhole signature.
 *
 * A rule is a set of criteria groups. All groups that are set must match (AND), inside a group any value
 * matches (OR). Facts that are unknown never match: a K162 has no destination class, so a class rule skips it,
 * while a rule that lists K162 as a type, or only limits the jump mass, can still match it.
 *
 * Facts: type (wormhole name e.g. "H296"), class (destination class), mass ("s"|"m"|"l"|"xl"),
 *        systemName, statics (wormhole names), effect. Null/empty means unknown.
 */
final class WatchMatcher {

    /**
     * jump mass sizes, smallest first
     */
    const MASS_ORDER = ['s' => 1, 'm' => 2, 'l' => 3, 'xl' => 4];

    const MAX_VALUES = 50;
    const MAX_VALUE_LENGTH = 40;

    /**
     * criteria groups that hold a list of values
     */
    const LIST_KEYS = ['classes', 'types', 'names', 'statics', 'effects'];

    /**
     * drop unknown keys and clean values
     * @param array<string, mixed> $criteria
     * @return array<string, mixed>
     */
    public static function sanitize(array $criteria) : array {
        $clean = [];

        foreach(self::LIST_KEYS as $key){
            if($values = self::cleanList($criteria[$key] ?? [])){
                $clean[$key] = $values;
            }
        }

        foreach(['massMin', 'massMax'] as $key){
            $value = strtolower((string)($criteria[$key] ?? ''));
            if(isset(self::MASS_ORDER[$value])){
                $clean[$key] = $value;
            }
        }

        return $clean;
    }

    /**
     * @param mixed $values
     * @return string[]
     */
    private static function cleanList(mixed $values) : array {
        $clean = [];
        foreach((array)$values as $value){
            if(!is_string($value) && !is_int($value)){
                continue;
            }
            $value = trim(preg_replace('/[\x00-\x1F\x7F]/u', '', (string)$value) ?? '');
            if($value !== '' && mb_strlen($value) <= self::MAX_VALUE_LENGTH){
                $clean[mb_strtolower($value)] = $value;
            }
            if(count($clean) >= self::MAX_VALUES){
                break;
            }
        }
        return array_values($clean);
    }

    /**
     * jump mass size of a wormhole by its max jump mass (kg)
     * @param int|float|null $massIndividual
     * @return string|null "s"|"m"|"l"|"xl"
     */
    public static function massSize(int|float|null $massIndividual) : ?string {
        $type = ConnectionModel::jumpMassTypeFromMass($massIndividual === null ? null : (int)$massIndividual);
        return $type === null ? null : substr($type, strlen('wh_jump_mass_'));
    }

    /**
     * @param array<string, mixed> $criteria sanitized criteria
     * @param array<string, mixed> $facts
     */
    public static function matches(array $criteria, array $facts) : bool {
        if(empty($criteria)){
            // a rule without criteria would match every wormhole
            return false;
        }

        foreach(self::LIST_KEYS as $key){
            if(!empty($criteria[$key]) && !self::matchesList($key, $criteria[$key], $facts)){
                return false;
            }
        }

        $mass = self::MASS_ORDER[$facts['mass'] ?? ''] ?? null;
        if(isset($criteria['massMin']) && ($mass === null || $mass < self::MASS_ORDER[$criteria['massMin']])){
            return false;
        }
        if(isset($criteria['massMax']) && ($mass === null || $mass > self::MASS_ORDER[$criteria['massMax']])){
            return false;
        }

        return true;
    }

    /**
     * @param string[] $values
     * @param array<string, mixed> $facts
     */
    private static function matchesList(string $key, array $values, array $facts) : bool {
        $values = array_map(mb_strtolower(...), $values);
        $lower = fn($value) => mb_strtolower((string)$value);

        return match($key){
            'classes' => !empty($facts['class']) && in_array($lower($facts['class']), $values, true),
            'types'   => !empty($facts['type']) && in_array($lower($facts['type']), $values, true),
            'effects' => !empty($facts['effect']) && in_array($lower($facts['effect']), $values, true),
            'statics' => !empty(array_intersect($values, array_map($lower, (array)($facts['statics'] ?? [])))),
            'names'   => !empty($facts['systemName']) && self::matchesName((string)$facts['systemName'], $values),
            default   => false,
        };
    }

    /**
     * system name against patterns, "*" is a wildcard
     * @param string[] $patterns
     */
    private static function matchesName(string $name, array $patterns) : bool {
        foreach($patterns as $pattern){
            $regex = '/^' . str_replace('\*', '.*', preg_quote($pattern, '/')) . '$/iu';
            if(preg_match($regex, $name)){
                return true;
            }
        }
        return false;
    }
}
