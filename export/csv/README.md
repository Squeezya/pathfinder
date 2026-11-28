# Seed data files

The `/setup` page imports these files. The same data is in `../sql/eve_universe.sql`.

| File | What it holds | Source |
|---|---|---|
| `system_static.csv` | Static wormholes of each system (`id;systemId;typeId`) | [Tripwire](https://bitbucket.org/daimian/tripwire/src/production/tools/statics.json) `tools/statics.json`, MIT licence. Regenerate with `../tools/build_system_static.php` |
| `system_position2d.csv` | Schematic 2D position of each k-space system (`systemId;x;y`, light years), the layout of the in-game 2D map. Read directly by the region map API (`/api/rest/Region`), not imported by `/setup` | CCP's SDE (`mapSolarSystems.jsonl`, `position2D`). Regenerate with `../tools/build_system_position2d.php` |
| `wormhole.csv` | Signature strength of each wormhole type (attribute 1908), which ESI does not provide | Inherited from the original Pathfinder (exodus4d) |

CCP publishes no statics: they are in neither ESI nor the SDE. Tripwire's list is compiled from
player reports, and each change is a commit in its repository.

Ship, structure and wormhole types come from ESI: see `../tools/refresh_universe_types.php`.
