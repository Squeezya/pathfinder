<?php

namespace Exodus4D\Pathfinder\Model\Pathfinder;

use Exodus4D\Pathfinder\Enum\ConnectionType;

/**
 * "eolUpdated"/"decayUpdated" of a wormhole lifetime stage, for models with both columns
 */
trait StageTimestampsTrait {

    /**
     * a stage timer starts when the stage gets marked or changed, and is cleared with it
     * @param string[] $type
     * @param string[] $currentType
     */
    protected function updateStageTimestamps(array $type, array $currentType) : void {
        $stages = [
            'eolUpdated' => array_column(ConnectionType::eolCases(), 'value'),
            'decayUpdated' => array_column(ConnectionType::decayCases(), 'value')
        ];
        foreach($stages as $field => $values){
            $new = array_values(array_intersect($type, $values));
            if(empty($new)){
                $this->$field = null;
            }elseif($new !== array_values(array_intersect($currentType, $values))){
                $this->touch($field);
            }
        }
    }
}
