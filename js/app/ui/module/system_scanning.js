define([
    'app/util',
    'module/base',
    'app/ui/region_map'
], (Util, BaseModule, RegionMap) => {
    'use strict';

    /**
     * SystemScanningModule class
     * -> scan state of the selected system on a region map (last scan, by whom, signature counts) and its wormholes:
     *    destination, size, time left, lifetime stage, mass
     *    (editable), preserve mass, scope, detach, jump bridges, pilots in the system. Data and actions come from the RegionMap of the map (RegionMap.getInstance(), onSystemWormholes())
     * -> not rendered on maps without a region view
     * @type {SystemScanningModule}
     */
    let SystemScanningModule = class SystemScanningModule extends BaseModule {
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
            this._copyEl.setAttribute('aria-label', 'copy these wormholes as text for Discord (markdown)');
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
            if(!RegionMap.getInstance(mapId)){
                return;
            }
            this._mapId = mapId;
            this._systemData = systemData;
            this._bodyEl = Object.assign(document.createElement('div'), {className: this._config.bodyClassName});
            this.moduleElement.append(this._bodyEl);

            this._bodyEl.addEventListener('click', e => this.onClick(e));
            this._copyEl.addEventListener('click', () => this.copy());
            this._stopListening = RegionMap.onSystemWormholes(mapId, data => this.renderWormholes(data));
            return this.moduleElement;
        }

        /**
         * @param systemWormholes   see RegionMap.setSystemWormholes()
         */
        renderWormholes(systemWormholes){
            if(!this._bodyEl){
                return;
            }
            // not drawn yet (region data loading)
            if(systemWormholes === undefined){
                if(this._wormholes === undefined){
                    this._copyEl.classList.add('hidden');
                    this._bodyEl.replaceChildren(this.newLabelElement('Loading…', ['label-default']));
                }
                return;
            }
            // the region map sends the selected system. Still the previous one (selected elsewhere, e.g. the standard
            // map): 'Loading…' and one redraw right away. Still another one after that: show it with its name (never
            // stuck empty)
            let otherSystem = systemWormholes && this._systemData &&
                String(systemWormholes.systemId) !== String(this._systemData.systemId);
            if(otherSystem && !this._redrawRequested){
                this._redrawRequested = true;
                if(this._wormholes === undefined){
                    this._copyEl.classList.add('hidden');
                    this._bodyEl.replaceChildren(this.newLabelElement('Loading…', ['label-default']));
                }
                setTimeout(() => {
                    let regionMap = this._stopListening ? RegionMap.getInstance(this._mapId) : null;
                    if(regionMap){
                        regionMap.drawOverlays();
                    }
                }, 0);
                return;
            }
            if(!otherSystem){
                this._redrawRequested = false;
            }
            this._otherSystemName = otherSystem ? systemWormholes.name : '';
            // the region map redraws every few seconds: only rebuild when something shown changed (keeps hover)
            let key = systemWormholes ? JSON.stringify([systemWormholes.rows.map(row => [row.name, row.label, row.type, row.to,
                row.state, row.timeEol, row.estimated, row.size, row.stageType, row.mass, row.connectionId,
                row.destSystemId, row.destClass, row.destEffect, row.scope, row.preserveMass, row.markedLate,
                row.massKnown, row.signatureId,
                SystemScanningModule.getTimeInfo(row),
                row.used === null ? null : Math.round(row.used * 100), RegionMap.formatTimeLeft(row)]),
                systemWormholes.pilots, systemWormholes.jove, systemWormholes.signatures, this._otherSystemName,
                systemWormholes.lastScanned ? RegionMap.formatAge(Math.max(0, Date.now() / 1000 - systemWormholes.lastScanned)) : '']) : '';
            if(this._wormholes !== undefined && key === this._renderKey){
                this._wormholes = systemWormholes;
                return;
            }
            this._renderKey = key;
            this._wormholes = systemWormholes;
            this._copyEl.classList.toggle('hidden', !systemWormholes || !SystemScanningModule.getWormholeRows(systemWormholes).length);
            if(!systemWormholes){
                this._infoEl.textContent = '';
                this._bodyEl.replaceChildren(this.newLabelElement('Not in the region of this map', ['label-default']));
                return;
            }

            this._infoEl.textContent = this._otherSystemName ? `showing ${this._otherSystemName}` : '';

            let els = [this.newSummaryElement(systemWormholes)];
            if(systemWormholes.rows.length){
                let tableEl = Object.assign(document.createElement('table'), {className: this._config.tableClass});
                tableEl.append(...systemWormholes.rows.map(row => this.newRowElement(row)));
                els.push(tableEl);
            }else{
                els.push(this.newLabelElement('No wormholes', ['label-default']));
            }
            if(systemWormholes.pilots.length){
                let pilotsEl = Object.assign(document.createElement('div'), {className: this._config.pilotsClass});
                pilotsEl.append(Object.assign(document.createElement('div'), {
                    className: this._config.subheadClass,
                    textContent: `${RegionMap.plural(systemWormholes.pilots.length, 'pilot')} here`
                }));
                for(let pilot of systemWormholes.pilots){
                    let pilotEl = document.createElement('div');
                    pilotEl.insertAdjacentHTML('beforeend', RegionMap.getShapeIconSvg(pilot));
                    pilotEl.append(
                        Object.assign(document.createElement('span'), {className: this._config.pilotNameClass, textContent: pilot.name}),
                        Object.assign(document.createElement('span'), {className: 'txt-color txt-color-grayLight', textContent: RegionMap.getPilotShipText(pilot)})
                    );
                    pilotsEl.append(pilotEl);
                }
                els.push(pilotsEl);
            }
            this._bodyEl.replaceChildren(...els);
        }

        /**
         * scan state of the system: last scan (age colored like the map dots, by whom), signature counts
         * -> "to identify": signatures without a group yet, the system needs more probing
         * @param systemWormholes   see RegionMap.setSystemWormholes()
         * @returns {HTMLDivElement}
         */
        newSummaryElement(systemWormholes){
            let summaryEl = Object.assign(document.createElement('div'), {className: this._config.summaryClass});
            let stat = (text, className = '') => {
                summaryEl.append(Object.assign(document.createElement('span'), {
                    className: `${this._config.statClass} ${className}`.trim(), textContent: text
                }));
            };
            let signatures = systemWormholes.signatures;
            let scanAge = systemWormholes.lastScanned ? Math.max(0, Date.now() / 1000 - systemWormholes.lastScanned) : Infinity;
            // "by": who changed the signatures last, only if that was this scan (not a later edit of one signature)
            let scannedBy = signatures && signatures.lastBy &&
                Math.abs((signatures.lastUpdated || 0) - systemWormholes.lastScanned) < SystemScanningModule.sameScanTime;
            stat(scanAge === Infinity ? 'never scanned' :
                `scanned ${RegionMap.formatAge(scanAge)} ago` + (scannedBy ? ` by ${signatures.lastBy}` : ''),
            `${this._config.statClass}-scan-${RegionMap.getScanLevel(scanAge)}`);
            if(signatures){
                stat(RegionMap.plural(signatures.total, 'signature'));
                if(signatures.unknown){
                    stat(`${signatures.unknown} to identify`, `${this._config.statClass}-todo`);
                }
                stat(RegionMap.plural(signatures.wormholes, 'wormhole'));
                stat(RegionMap.plural(signatures.anomalies, 'anomaly', 'anomalies'));
            }
            if(systemWormholes.jove){
                stat('Jove Observatory', `${this._config.statClass}-jove`);
            }
            return summaryEl;
        }

        /**
         * age of a wormhole, the EVE time it closes, a warning for a time mark that outlived the type's lifetime
         * @param row   RegionMap.getWormholes() row
         * @returns {string}
         */
        static getTimeInfo(row){
            return [row.born ? `${RegionMap.formatAge(Math.max(0, Date.now() / 1000 - row.born))} old` : '',
                row.closes ? `closes ${RegionMap.getTimePrefix(row)}${RegionMap.formatEveTime(row.closes)} ET` : '',
                // makes a wrong click visible: click the mark again to clear it
                row.markedLate ? 'marked after its lifetime' : '']
                .filter(Boolean).join(' · ');
        }

        /**
         * table row of a wormhole: signature, destination, time left, size, lifetime stage, mass
         * @param row   RegionMap.getWormholes() row
         * @returns {HTMLTableRowElement}
         */
        newRowElement(row){
            let editable = !!row.connectionId && !row.eveScout;
            // jump bridges, abyssal: no size, time or mass, only scope and detach
            let wormhole = !row.scope || row.scope === 'wh';
            // "Leads to" not set: size, time and mass are saved on the signature
            let onSignature = !row.connectionId && !!row.signatureId && wormhole;
            let settable = editable || onSignature;
            let cls = this._config.rowClass;
            let rowEl = Object.assign(document.createElement('tr'), {
                className: `${cls} ${cls}-${row.state}` + (row.timeEol ? ` ${cls}-eol` : '') + (settable ? '' : ` ${cls}-static`)
            });
            if(editable){
                rowEl.dataset.connectionId = row.connectionId;
            }else if(onSignature){
                rowEl.dataset.signatureId = row.signatureId;
            }
            let td = (className, ...children) => {
                let tdEl = Object.assign(document.createElement('td'), {className});
                tdEl.append(...children);
                return tdEl;
            };
            let button = (text, action, active, enabled = editable) => {
                let buttonEl = Object.assign(document.createElement('span'), {
                    className: `${this._config.buttonClass}` + (active ? ' active' : ''),
                    textContent: text
                });
                if(enabled){
                    buttonEl.dataset.whAction = action;
                }
                return buttonEl;
            };

            // destination: icons of wanted wormholes, click -> select that system
            let destEl = Object.assign(document.createElement('span'), {
                className: this._config.destClass
            });
            let {prefix, security, name} = RegionMap.getLabelParts(row.label, row.destClass);
            let icons = RegionMap.getInterestIcons(row);
            destEl.append(icons ? `${icons} ` : '', prefix);
            if(security){
                destEl.append(Object.assign(document.createElement('span'), {
                    className: Util.getSecurityClassForSystem(security),
                    textContent: security
                }), name ? ' ' : '');
            }
            destEl.append(name);
            if(row.destSystemId){
                destEl.dataset.destSystemId = row.destSystemId;
            }
            let destCellEls = [destEl];
            if(row.state === 'gone'){
                destCellEls.push(Object.assign(document.createElement('span'), {className: 'label label-default', textContent: RegionMap.whClosedTag}));
            }
            if(!settable){
                // no hover text: say why the buttons do nothing
                destCellEls.push(Object.assign(document.createElement('span'), {className: this._config.typeClass,
                    textContent: row.eveScout ? 'EVE-Scout' : 'set "Leads to" first'}));
            }
            if(row.type){
                destCellEls.push(Object.assign(document.createElement('span'), {className: this._config.typeClass, textContent: row.type}));
            }

            // time left: bar of the whole lifetime, colored by the time left (see RegionMap.getTimeLevel())
            let timeLevel = RegionMap.getTimeLevel(row);
            let barEl = Object.assign(document.createElement('div'), {className: this._config.timeBarClass});
            if(timeLevel){
                barEl.classList.add(`${this._config.timeFillClass}-${timeLevel}`);       // elapsed part: faint
                barEl.append(Object.assign(document.createElement('div'), {
                    className: `${this._config.timeFillClass} ${this._config.timeFillClass}-${timeLevel}`
                }));
                barEl.firstChild.style.width = `${Math.round((row.used === null ? 1 : 1 - row.used) * 100)}%`;
            }
            let timeText = RegionMap.formatTimeLeft(row);
            barEl.append(Object.assign(document.createElement('span'), {textContent: timeText}));
            let timeInfo = SystemScanningModule.getTimeInfo(row);

            let stages = Object.entries(RegionMap.whStages).filter(([, stage]) => stage.button);

            let groupEl = els => {
                let el = Object.assign(document.createElement('span'), {className: this._config.groupClass});
                el.append(...els);
                return el;
            };

            // size, time left, lifetime stage, mass
            let wormholeCells = () => [
                td(this._config.timeClass, barEl, Object.assign(document.createElement('div'), {
                    className: this._config.typeClass, textContent: timeInfo
                })),
                td('', groupEl(RegionMap.whSizes.map(([label, type]) => button(label, `size:${type}`, row.size === label, settable)))),
                td('', groupEl(stages.map(([type, stage]) => button(stage.button, `stage:${type}`, row.stageType === type, settable)))),
                td('', groupEl(RegionMap.whMasses.map(([mass, type]) => button(mass === 'critical' ? 'crit' : mass, `mass:${type}`,
                    settable && row.massKnown && row.mass === mass, settable))))
            ];
            // preserve mass, scope (not abyssal: it stays abyssal), detach (delete the connection)
            let connectionCells = () => [
                ...(wormhole ? [td('', groupEl([button('preserve mass', 'flag:preserve_mass', row.preserveMass)]))] : []),
                ...(wormhole || row.scope === 'jumpbridge' ? [td('', groupEl(RegionMap.whScopes.map(([label, scope]) =>
                    button(label, `scope:${scope}`, (row.scope || 'wh') === scope))))] : []),
                td('', groupEl([button('detach', 'detach:', false)]))
            ];

            rowEl.append(
                td(this._config.sigClass, row.name ? row.name.toUpperCase() : (wormhole ? '?' : '')),
                td('', ...destCellEls),
                ...(wormhole ? wormholeCells() : []),
                ...(editable ? connectionCells() : [])
            );
            return rowEl;
        }

        /**
         * clicks in the body: buttons (size, stage, mass), destination (select it)
         * @param e
         */
        onClick(e){
            let regionMap = RegionMap.getInstance(this._mapId);
            if(!regionMap){
                return;
            }
            // destination: select it, not after selecting its text
            let destEl = e.target.closest('[data-dest-system-id]');
            if(destEl){
                if(!String(window.getSelection() || '')){
                    regionMap.onSystemClick(parseInt(destEl.dataset.destSystemId));
                }
                return;
            }
            let actionEl = e.target.closest('[data-wh-action]');
            let rowEl = actionEl ? actionEl.closest('[data-connection-id], [data-signature-id]') : null;
            if(rowEl && rowEl.dataset.connectionId){
                regionMap.setWormholeType(parseInt(rowEl.dataset.connectionId), actionEl.dataset.whAction);
            }else if(rowEl){
                regionMap.setSignatureWormholeType(parseInt(rowEl.dataset.signatureId), actionEl.dataset.whAction);
            }
        }

        /**
         * @param systemWormholes
         * @returns {Array}     rows without jump bridges and abyssal connections (listed, but not wormholes)
         */
        static getWormholeRows(systemWormholes){
            return systemWormholes.rows.filter(row => !row.scope || row.scope === 'wh');
        }

        /**
         * copy the wormholes as text for Discord (markdown)
         */
        copy(){
            let wormholes = this._wormholes;
            let rows = wormholes ? SystemScanningModule.getWormholeRows(wormholes) : [];
            if(rows.length){
                RegionMap.copyReport(RegionMap.getWormholeReport(wormholes.name, rows), `${wormholes.name} wormholes`);
            }
        }

        /**
         * stop listening to the region map (module hides before it gets destroyed)
         */
        stopListening(){
            if(this._stopListening){
                this._stopListening();
                this._stopListening = null;
            }
        }

        beforeHide(){
            this.stopListening();
            super.beforeHide();
        }

        beforeDestroy(){
            this.stopListening();
            super.beforeDestroy();
        }
    };

    SystemScanningModule.sameScanTime = 120;                                    // s: signature change this close to the scan = same scan

    SystemScanningModule.isPlugin = false;                                     // module is not defined as 'plugin'
    SystemScanningModule.scope = 'system';                                     // module scope controls how module gets updated and what type of data is injected
    SystemScanningModule.sortArea = 'a';                                       // default sortable area
    SystemScanningModule.position = 3.5;                                       // default sort/order position: between graphs (3) and signatures (4), not equal to another module (their order would flip)
    SystemScanningModule.label = 'Scanning';                                  // static module label (e.g. description)

    SystemScanningModule.defaultConfig = {
        className: 'pf-system-scanning-module',                                // class for module
        sortTargetAreas: ['a', 'b', 'c'],                                       // sortable areas where module can be dragged into
        headline: 'Scanning',

        infoClass: 'pf-system-scanning-info',                                  // header: "showing <system>" (data of another system)
        tableClass: 'pf-system-scanning-table',
        rowClass: 'pf-system-scanning-row',                                    // + -<state>, -eol, -static
        sigClass: 'pf-system-scanning-sig',
        destClass: 'pf-system-scanning-dest',
        typeClass: 'pf-system-scanning-type',
        timeClass: 'pf-system-scanning-time',
        timeBarClass: 'pf-system-scanning-timebar',
        timeFillClass: 'pf-system-scanning-timefill',                          // + -<level> (RegionMap.getTimeLevel())
        groupClass: 'pf-system-scanning-group',
        buttonClass: 'pf-system-scanning-button',
        pilotsClass: 'pf-system-scanning-pilots',
        summaryClass: 'pf-system-scanning-summary',                             // scan age, signature counts
        statClass: 'pf-system-scanning-stat',                                   // + -scan-<level>, -todo, -jove
        subheadClass: 'pf-system-scanning-subhead',
        pilotNameClass: 'pf-system-scanning-pilot'
    };

    return SystemScanningModule;
});
