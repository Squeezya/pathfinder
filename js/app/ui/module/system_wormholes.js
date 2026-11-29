define([
    'module/base',
    'app/map/util',
    'app/ui/region_map'
], (BaseModule, MapUtil, RegionMap) => {
    'use strict';

    /**
     * SystemWormholesModule class
     * -> wormholes of the selected system on a region map: destination, size, time left, lifetime stage, mass
     *    (editable), pilots in the system. Data and actions come from the RegionMap of the map
     * -> not rendered on maps without a region view
     * @type {SystemWormholesModule}
     */
    let SystemWormholesModule = class SystemWormholesModule extends BaseModule {
        constructor(config = {}){
            super(Object.assign({}, new.target.defaultConfig, config));
        }

        /**
         * module header: headline, scan age, copy button
         * @param text
         * @returns {HTMLDivElement}
         */
        newHeaderElement(text){
            let headEl = super.newHeaderElement(text);
            let toolbarEl = this.newHeadlineToolbarElement();
            this._infoEl = Object.assign(document.createElement('span'), {className: this._config.infoClass});
            this._copyEl = this.newIconElement(['fa-copy', 'fa-fw', this._config.moduleHeadlineIconClass]);
            this._copyEl.title = 'copy these wormholes as text for Discord (markdown)';
            toolbarEl.append(this._infoEl, this._copyEl);
            headEl.append(toolbarEl);
            return headEl;
        }

        /**
         * @param mapId
         * @param systemData
         * @returns {HTMLElement|undefined}     undefined: no region view on this map (module not shown)
         */
        render(mapId, systemData){
            this._regionMap = SystemWormholesModule.getRegionMap(mapId);
            if(!this._regionMap){
                return;
            }
            this._systemData = systemData;
            this._bodyEl = Object.assign(document.createElement('div'), {className: this._config.bodyClassName});
            this.moduleElement.append(this._bodyEl);

            this._bodyEl.addEventListener('click', e => this.onClick(e));
            this._copyEl.addEventListener('click', () => this.copy());
            this._stopListening = this._regionMap.onSystemWormholes(data => this.update(data));
            return this.moduleElement;
        }

        /**
         * new wormholes of the selected system (region map redraw) or system data (module update)
         * @param data  RegionMap systemWormholes ({systemId, rows, ...}) or system data (ignored: the region map
         *              redraws on the same map update)
         * @returns {Promise}
         */
        update(data){
            if(data === null || (data && Array.isArray(data.rows))){
                this.renderWormholes(data);
            }
            return Promise.resolve({action: 'update', data: {module: this}});
        }

        /**
         * @param systemWormholes   see RegionMap.setSystemWormholes()
         */
        renderWormholes(systemWormholes){
            if(!this._bodyEl){
                return;
            }
            // another system than this module's one (selection changing): wait for the module of the new one
            if(systemWormholes && this._systemData && systemWormholes.systemId !== this._systemData.systemId){
                return;
            }
            this._wormholes = systemWormholes;
            this._copyEl.classList.toggle('hidden', !systemWormholes || !systemWormholes.rows.length);
            if(!systemWormholes){
                this._infoEl.textContent = '';
                this._bodyEl.replaceChildren(this.newLabelElement('Not in the region of this map', ['label-default']));
                return;
            }

            let scanAge = systemWormholes.lastScanned ? Math.max(0, Date.now() / 1000 - systemWormholes.lastScanned) : 0;
            this._infoEl.textContent = [
                systemWormholes.jove ? 'Jove Observatory' : '',
                scanAge ? `scanned ${RegionMap.formatAge(scanAge)} ago` : 'not scanned'
            ].filter(Boolean).join(' · ');

            let els = [];
            if(systemWormholes.rows.length){
                let tableEl = Object.assign(document.createElement('table'), {className: this._config.tableClass});
                tableEl.append(...systemWormholes.rows.map(row => this.newRowElement(row)));
                els.push(tableEl);
            }else{
                els.push(this.newLabelElement('No wormholes', ['label-default']));
            }
            if(systemWormholes.pilots.length){
                let pilotsEl = Object.assign(document.createElement('div'), {className: this._config.pilotsClass});
                for(let pilot of systemWormholes.pilots){
                    let pilotEl = document.createElement('div');
                    pilotEl.append(
                        Object.assign(document.createElement('span'), {className: this._config.pilotNameClass, textContent: pilot.name}),
                        Object.assign(document.createElement('span'), {className: 'txt-color txt-color-grayLight', textContent: pilot.ship})
                    );
                    pilotsEl.append(pilotEl);
                }
                els.push(pilotsEl);
            }
            this._bodyEl.replaceChildren(...els);
        }

        /**
         * table row of a wormhole: signature, destination, time left, size, lifetime stage, mass
         * @param row   RegionMap.getWormholes() row
         * @returns {HTMLTableRowElement}
         */
        newRowElement(row){
            let editable = !!row.connectionId;
            let cls = this._config.rowClass;
            let rowEl = Object.assign(document.createElement('tr'), {
                className: `${cls} ${cls}-${row.state}` + (row.timeEol ? ` ${cls}-eol` : '') + (editable ? '' : ` ${cls}-static`),
                title: `${row.name ? row.name.toUpperCase() + ' → ' : ''}${row.to}${row.type ? ` (${row.type})` : ''}` +
                    `${row.size ? `, size ${row.size}` : ''}: ${row.text}` +
                    (editable ? '' : '\nno connection yet: set "Leads to" in the signature first')
            });
            if(editable){
                rowEl.dataset.connectionId = row.connectionId;
            }
            let td = (className, ...children) => {
                let tdEl = Object.assign(document.createElement('td'), {className});
                tdEl.append(...children);
                return tdEl;
            };
            let button = (text, action, active, title = '') => {
                let buttonEl = Object.assign(document.createElement('span'), {
                    className: `${this._config.buttonClass}` + (active ? ' active' : ''),
                    textContent: text,
                    title
                });
                if(editable){
                    buttonEl.dataset.whAction = action;
                }
                return buttonEl;
            };

            // destination: icons of wanted wormholes, click -> select that system
            let destEl = Object.assign(document.createElement('span'), {
                className: this._config.destClass,
                textContent: [RegionMap.getInterestIcons(row), row.label].filter(Boolean).join(' ')
            });
            if(row.destSystemId){
                destEl.dataset.destSystemId = row.destSystemId;
                destEl.title = `select ${row.to} (signatures, killboard, ...)`;
            }
            let destCellEls = [destEl];
            if(row.state === 'gone'){
                destCellEls.push(Object.assign(document.createElement('span'), {className: 'label label-default', textContent: RegionMap.whClosedTag}));
            }
            if(row.type){
                destCellEls.push(Object.assign(document.createElement('span'), {className: this._config.typeClass, textContent: row.type}));
            }

            // time left: bar of the whole lifetime, colored by the time left (see RegionMap.getTimeLevel())
            let timeLevel = RegionMap.getTimeLevel(row);
            let barEl = Object.assign(document.createElement('div'), {className: this._config.timeBarClass});
            if(timeLevel){
                barEl.append(Object.assign(document.createElement('div'), {
                    className: `${this._config.timeFillClass} ${this._config.timeFillClass}-${timeLevel}`
                }));
                barEl.firstChild.style.width = `${Math.round((row.used === null ? 1 : 1 - row.used) * 100)}%`;
            }
            let timeText = row.closes ? `${row.estimated ? '~' : ''}${RegionMap.formatAge(Math.max(0, row.closes - Date.now() / 1000))}` :
                (row.state === 'gone' ? 'closed?' : '');
            barEl.append(Object.assign(document.createElement('span'), {textContent: timeText}));

            let sizes = [['S', 'wh_jump_mass_s'], ['M', 'wh_jump_mass_m'], ['L', 'wh_jump_mass_l'], ['XL', 'wh_jump_mass_xl']];
            let stages = Object.entries(RegionMap.whStages).filter(([, stage]) => stage.button);
            let masses = [['stable', 'wh_fresh'], ['reduced', 'wh_reduced'], ['critical', 'wh_critical']];

            let groupEl = els => {
                let el = Object.assign(document.createElement('span'), {className: this._config.groupClass});
                el.append(...els);
                return el;
            };

            rowEl.append(
                td(this._config.sigClass, row.name ? row.name.toUpperCase() : '?'),
                td('', ...destCellEls),
                td(this._config.timeClass, barEl),
                td('', groupEl(sizes.map(([label, type]) => button(label, `size:${type}`, row.size === label)))),
                td('', groupEl(stages.map(([type, stage]) => button(stage.button, `stage:${type}`, row.stageType === type, stage.text)))),
                td('', groupEl(masses.map(([mass, type]) => button(mass === 'critical' ? 'crit' : mass, `mass:${type}`,
                    editable && row.mass === mass, `mass ${mass}`))))
            );
            return rowEl;
        }

        /**
         * clicks in the body: buttons (size, stage, mass), destination (select it)
         * @param e
         */
        onClick(e){
            if(!this._regionMap || String(window.getSelection() || '')){
                return;
            }
            let destEl = e.target.closest('[data-dest-system-id]');
            if(destEl){
                this._regionMap.onSystemClick(parseInt(destEl.dataset.destSystemId));
                return;
            }
            let actionEl = e.target.closest('[data-wh-action]');
            let rowEl = actionEl ? actionEl.closest('[data-connection-id]') : null;
            if(actionEl && rowEl){
                this._regionMap.setWormholeType(parseInt(rowEl.dataset.connectionId), actionEl.dataset.whAction);
            }
        }

        /**
         * copy the wormholes as text for Discord (markdown)
         */
        copy(){
            let wormholes = this._wormholes;
            if(wormholes && wormholes.rows.length){
                RegionMap.copyReport(RegionMap.getWormholeReport(wormholes.name, wormholes.rows), `${wormholes.name} wormholes`);
            }
        }

        beforeDestroy(){
            if(this._stopListening){
                this._stopListening();
                this._stopListening = null;
            }
            super.beforeDestroy();
        }

        /**
         * region view of a map (RegionMap instance on its map area), if it has one
         * @param mapId
         * @returns {RegionMap|null}
         */
        static getRegionMap(mapId){
            let map = MapUtil.getMapInstance(mapId);
            let mapEl = map ? map.getContainer() : null;
            let areaEl = mapEl ? mapEl.closest('.mCustomScrollbar') : null;
            return (areaEl && areaEl.pfRegionMap) || null;
        }
    };

    SystemWormholesModule.isPlugin = false;                                     // module is not defined as 'plugin'
    SystemWormholesModule.scope = 'system';                                     // module scope controls how module gets updated and what type of data is injected
    SystemWormholesModule.sortArea = 'a';                                       // default sortable area
    SystemWormholesModule.position = 3;                                         // default sort/order position within sortable area
    SystemWormholesModule.label = 'Wormholes';                                  // static module label (e.g. description)

    SystemWormholesModule.defaultConfig = {
        className: 'pf-system-wormholes-module',                                // class for module
        sortTargetAreas: ['a', 'b', 'c'],                                       // sortable areas where module can be dragged into
        headline: 'Wormholes',

        infoClass: 'pf-system-wormholes-info',                                  // scan age, Jove (header)
        tableClass: 'pf-system-wormholes-table',
        rowClass: 'pf-system-wormholes-row',                                    // + -<state>, -eol, -static
        sigClass: 'pf-system-wormholes-sig',
        destClass: 'pf-system-wormholes-dest',
        typeClass: 'pf-system-wormholes-type',
        timeClass: 'pf-system-wormholes-time',
        timeBarClass: 'pf-system-wormholes-timebar',
        timeFillClass: 'pf-system-wormholes-timefill',                          // + -<level> (RegionMap.getTimeLevel())
        groupClass: 'pf-system-wormholes-group',
        buttonClass: 'pf-system-wormholes-button',
        pilotsClass: 'pf-system-wormholes-pilots',
        pilotNameClass: 'pf-system-wormholes-pilot'
    };

    return SystemWormholesModule;
});
