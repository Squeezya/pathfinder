define([
    'jquery',
    'app/init',
    'app/util',
    'bootbox',
    'app/map/util',
    'app/map/map'
], ($, Init, Util, bootbox, MapUtil, MapModule) => {
    'use strict';

    const SVG_NS = 'http://www.w3.org/2000/svg';

    /**
     * create a SVG element
     * @param name
     * @param attrs
     * @returns {SVGElement}
     */
    let svgEl = (name, attrs = {}) => {
        let el = document.createElementNS(SVG_NS, name);
        for(let [key, value] of Object.entries(attrs)){
            el.setAttribute(key, value);
        }
        return el;
    };

    /**
     * RegionMap class
     * -> view of a "region map" (map with a regionId): the k-space region in CCP's in-game 2D layout (stargates),
     *    with the systems, wormhole connections and characters of that map on top of it
     * -> drawn over the (hidden) standard map in the map tab. The standard map keeps working underneath
     *    (map updates, location tracking, system modules) and can be shown with a tool next to the map tabs
     * @type {RegionMap}
     */
    let RegionMap = class RegionMap {

        /**
         * @param areaEl    map area element of the map tab
         * @param options   {mapId: int, regionId: int, map: jsPlumb instance}
         */
        constructor(areaEl, options = {}){
            this._areaEl = areaEl;
            this._mapId = options.mapId;
            this._regionId = options.regionId;
            this._map = options.map;
            this._regionData = null;
            this._layout = null;
            this._pendingTypes = new Map();     // connectionId => {types, scope, time}: set in the Scanning module, not yet in the map data
            this._pendingSigTypes = new Map();  // signatureId => {data, time}: same for a wormhole without connection
            this._systemWormholes = undefined;  // wormholes of the selected system, see setSystemWormholes()
            RegionMap.instances.set(parseInt(this._mapId), this);

            this._wrapperEl = Object.assign(document.createElement('div'), {className: 'pf-region-map'});

            // tools next to the map tabs (styled like the tabs), shown while this map's tab is shown. See attachTabTools()
            // label: screen readers only, no hover text (touch screens have no hover)
            let newTool = (icon, label) => {
                let listEl = Object.assign(document.createElement('li'), {className: 'pf-region-map-tabtool pf-map-type-tab-default'});
                let linkEl = Object.assign(document.createElement('a'), {href: '#'});
                linkEl.setAttribute('aria-label', label);
                linkEl.append(Object.assign(document.createElement('i'), {className: `fas fa-fw ${icon}`}));
                listEl.append(linkEl);
                return listEl;
            };
            let infoListEl = Object.assign(document.createElement('li'), {className: 'pf-region-map-tabtool pf-region-map-tabinfo'});
            this._infoEl = document.createElement('span');
            infoListEl.append(this._infoEl);
            // map actions (also on the maximized map): view, home view, maximize, map type, help
            this._toggleEl = newTool('fa-sitemap', 'Switch to the standard map (boxes and connections, read-only). Click again for the region view');
            this._fitEl = newTool('fa-expand', 'Fit the whole region');
            // maximize map (if available, see MapUtil.toggleMapMaximized()): two diagonal arrows, drawn (not in Font Awesome 5.9)
            this._maximizeEl = null;
            if(typeof MapUtil.toggleMapMaximized === 'function'){
                this._maximizeEl = newTool('', 'Maximize map (Esc: restore)');
                this._maximizeIconEl = svgEl('path', {d: RegionMap.maximizeIconPath});
                let iconEl = svgEl('svg', {class: 'pf-region-map-tabtool-svg', viewBox: '0 0 16 16'});
                iconEl.append(this._maximizeIconEl);
                this._maximizeEl.firstChild.replaceChildren(iconEl);
            }
            // tool with a dropdown menu: a click on the tool toggles it, onButton() handles clicks on its buttons
            let addMenu = (toolEl, menuEl, onButton) => {
                toolEl.append(menuEl);
                toolEl.firstChild.addEventListener('click', e => {
                    e.preventDefault();
                    e.stopPropagation();
                    this.closeDropdowns(toolEl);
                    menuEl.classList.toggle('in');
                });
                menuEl.addEventListener('click', e => {
                    e.preventDefault();
                    e.stopPropagation();
                    let buttonEl = e.target.closest('button');
                    if(buttonEl){
                        onButton(buttonEl);
                    }
                });
            };
            // view: wormholes, or the valuable sites of one group (stored per map). Icon: what is shown
            this._siteGroup = '';
            this._viewEl = newTool(RegionMap.wormholeViewIcon, 'View');
            this._viewMenuEl = RegionMap.newViewMenu();
            addMenu(this._viewEl, this._viewMenuEl, buttonEl => {
                this._viewMenuEl.classList.remove('in');
                this.setSiteGroup(buttonEl.dataset.group);     // '': wormholes
                Util.getLocalStore('map').setItem(`${this._mapId}.regionSiteGroup`, this._siteGroup);
            });
            this.setSiteGroup('');
            Util.getLocalStore('map').getItem(this._mapId).then(data => {
                // regionSiteGroups, regionOreView: stored by former versions
                let key = Util.getObjVal(data || {}, 'regionSiteGroup');
                if(typeof key !== 'string'){
                    key = data && data.regionSiteGroups ? data.regionSiteGroups[0] : (data && data.regionOreView ? 'ore' : '');
                }
                this.setSiteGroup(key);
                this.setHiddenFeatures(Util.getObjVal(data || {}, 'regionHiddenFeatures') || []);
            });
            // features: parts of the region view that can be hidden (stored per map, like the layout settings)
            this._featuresEl = newTool('fa-sliders-h', 'Map features');
            this._featuresEl.classList.add(RegionMap.featuresToolClass);
            this._featuresMenuEl = RegionMap.newFeaturesMenu();
            addMenu(this._featuresEl, this._featuresMenuEl, buttonEl => {      // menu stays open: several can be switched
                let hidden = new Set(this._hiddenFeatures);
                let key = buttonEl.dataset.feature;
                if(!hidden.delete(key)){
                    hidden.add(key);
                }
                this.setHiddenFeatures([...hidden]);
                Util.getLocalStore('map').setItem(`${this._mapId}.regionHiddenFeatures`, [...this._hiddenFeatures]);
            });
            this.setHiddenFeatures([]);
            this._legendButtonEl = newTool('fa-question', 'Legend');
            this._mapToolEls = [this._viewEl, this._fitEl, this._maximizeEl, this._toggleEl, this._legendButtonEl].filter(el => el);
            // ... then (not on the maximized map) share
            this._shareEl = newTool('fa-share-alt', 'Share the interesting wormholes of the region (drifter space, small ship holes) as text for Discord (markdown)');
            this._shareEl.classList.add('pf-region-map-tabtool-group');
            this._tabToolEls = [infoListEl, ...this._mapToolEls, this._shareEl, this._featuresEl];
            // maximized map: the tab bar is covered -> the tools float on the map
            this._floatingToolsEl = Object.assign(document.createElement('ul'), {className: 'nav nav-tabs pf-region-map-tabtools-floating'});

            // legend (hidden until the "?" button is clicked)
            this._legendEl = RegionMap.newLegendElement();

            this._svgEl = svgEl('svg', {class: 'pf-region-map-svg'});
            this._linkLayerEl = svgEl('g', {class: 'pf-region-map-links'});
            this._whLayerEl = svgEl('g', {class: 'pf-region-map-wormholes'});
            this._siteLeaderLayerEl = svgEl('g', {class: 'pf-region-map-siteleaders'});
            this._nodeLayerEl = svgEl('g', {class: 'pf-region-map-nodes'});
            this._svgEl.append(this._linkLayerEl, this._whLayerEl, this._siteLeaderLayerEl,
                this._nodeLayerEl);

            // selected system outside the region: how it connects to the region
            this._selectedEl = Object.assign(document.createElement('div'), {className: 'pf-region-map-selected hidden'});
            this._selectedEl.addEventListener('click', e => {
                let nameEl = e.target.closest('[data-center-system-id]');
                if(nameEl){
                    this.centerOnSystem(parseInt(nameEl.dataset.centerSystemId));
                }
            });

            this._wrapperEl.append(this._svgEl, this._selectedEl);
            // legend: drops down from its tool (outside the map, not cut by a low map)
            this._legendButtonEl.append(this._legendEl);
            this._legendEl.addEventListener('click', e => e.stopPropagation());
            areaEl.append(this._wrapperEl, this._floatingToolsEl);
            this.attachTabTools();

            this.setObserver();
            this.setReadOnlyGuard();

            // current character jumped -> "follow"
            this._followEvent = `pf:changedUserData.pfRegionMap${this._mapId}`;
            $(document).on(this._followEvent, (e, changes) => {
                if(changes.characterSystemId){
                    this.followLocation();
                }
            });

            this._infoEl.textContent = 'loading region…';
            let extraIds = this.getExtraIds(this.getMapData());
            this._extraKey = extraIds.join(',');
            this._loadPromise = RegionMap.getRegionData(this._regionId, 0, extraIds).then(regionData => {
                if(this._destroyed){
                    return;
                }
                if(regionData && regionData.id){
                    this._regionData = regionData;
                    this.drawRegion();
                    this.loadKills();
                    this.loadEveScout();
                }else{
                    this._infoEl.textContent = 'region not found';
                }
            });

            // location and map users change between map updates -> redraw dynamic data regularly (only if visible)
            this._interval = setInterval(() => {
                this.attachTabTools();      // tab bar rebuilt, or the settings tab added later
                if(this.isVisible()){
                    this.loadKills();
                    this.loadEveScout();
                    this.drawOverlays();
                }
            }, RegionMap.updateInterval);
        }

        /**
         * standard view of a region map is read-only: no dragging, alias editing, context menus or edit shortcuts
         * -> capture listeners on the map area stop those events before the map handlers see them
         * -> single clicks still select a system (system modules below the map)
         */
        setReadOnlyGuard(){
            let isMapEvent = e => this._areaEl.classList.contains(RegionMap.standardViewClass) &&
                !!this.getMapElement() && this.getMapElement().contains(e.target);

            let stop = e => {
                if(isMapEvent(e)){
                    e.stopPropagation();
                    if(e.type !== 'mousedown'){
                        e.preventDefault();
                    }
                }
            };

            this._guardListeners = {
                mousedown: e => {
                    if(e.button !== 1){     // keep middle click (browser autoscroll)
                        stop(e);
                    }
                },
                dblclick: stop,
                contextmenu: e => {
                    // connections keep their menu (mass, EOL, ...), systems and the map are read-only
                    if(!(e.target.closest && e.target.closest('.jtk-connector, .jtk-overlay'))){
                        stop(e);
                    }
                },
                click: e => {
                    // double click (alias edit) or ctrl+click (multi select for delete)
                    if(e.detail > 1 || e.ctrlKey){
                        stop(e);
                    }
                },
                keydown: e => {
                    // map edit shortcuts (both views): Alt+2 new system, Alt+N rename, Ctrl+A select all, Ctrl+D delete
                    // -> others (Ctrl+V paste signatures, Alt+M maximize, ...) keep working
                    let key = (e.key || '').toUpperCase();
                    if((e.altKey && ['2', 'N'].includes(key)) || (e.ctrlKey && ['A', 'D'].includes(key))){
                        e.stopPropagation();
                        e.preventDefault();
                    }
                }
            };
            for(let [type, listener] of Object.entries(this._guardListeners)){
                this._areaEl.addEventListener(type, listener, {capture: true});
            }
        }

        /**
         * standard map element (DOM)
         * @returns {HTMLElement|null}
         */
        /**
         * Scanning module buttons: size, lifetime stage (>1d, <1d, <4h, <1h, 0h), mass, preserve mass, scope, detach
         * -> saved with the next map update, detach right away (after a confirm, like scope)
         * @param connectionId
         * @param action    "size:wh_jump_mass_l", "stage:wh_eol1", "mass:wh_reduced", "flag:preserve_mass",
         *                  "scope:jumpbridge", "detach:"
         */
        setWormholeType(connectionId, action){
            let connection = connectionId ? $().getConnectionById(this._mapId, connectionId) : null;
            if(!connection){
                Util.showNotify({title: 'Connection not found', type: 'error'});
                return;
            }
            let [kind, type] = action.split(':');
            if(kind === 'detach'){
                bootbox.confirm('Is this connection really gone?', result => {
                    if(result){
                        MapUtil.deleteConnections([connection]);
                    }
                });
                return;
            }
            if(kind === 'scope'){
                if(connection.scope !== type){
                    let label = scope => MapUtil.getScopeInfoForConnection(scope, 'label');
                    bootbox.confirm(`Change scope from ${label(connection.scope)} to ${label(type)}?`, result => {
                        if(result){
                            MapModule.setConnectionScope(connection, type);
                            this.setPendingTypes(connection);
                        }
                    });
                }
                return;
            }
            if(kind === 'flag'){
                MapUtil.toggleConnectionType(connection, type);
            }else if(kind === 'size'){
                // click the active size again: unknown
                MapUtil.setConnectionJumpMassType(connection, connection.hasType(type) ? undefined : type);
            }else if(kind === 'stage'){
                // click the active stage again: none
                MapUtil.setConnectionLifetimeType(connection, connection.hasType(type) ? undefined : type);
            }else if(kind === 'mass'){
                MapUtil.setConnectionMassStatusType(connection, type);
            }else{
                return;
            }
            this.setPendingTypes(connection);
        }

        /**
         * Scanning module buttons of a wormhole without connection ("Leads to" not set): size, lifetime stage, mass
         * -> saved on the signature, moved to the connection once it is linked
         * @param signatureId
         * @param action    see setWormholeType()
         */
        setSignatureWormholeType(signatureId, action){
            let sig = [...this.getMapData().systems.values()].flatMap(system => system.wormholes || [])
                .find(sig => sig.id === signatureId);
            let [kind, type] = action.split(':');
            let group = {
                size: MapUtil.allConnectionJumpMassTypes(),
                stage: MapUtil.allConnectionLifetimeTypes(),
                mass: MapUtil.allConnectionMassStatusTypes()
            }[kind];
            if(!sig || !group){
                return;
            }
            let current = sig.connectionType || [];
            let types = current.filter(currentType => !group.includes(currentType));
            // click the active size or stage again: none
            if(kind === 'mass' || !current.includes(type)){
                types.push(type);
            }
            let time = Date.now();
            this._pendingSigTypes.set(signatureId, {types, time});
            this.drawOverlays();

            Util.request('PATCH', 'Signature', signatureId, {connectionType: types}).catch(() => {
                this._pendingSigTypes.delete(signatureId);
                this.drawOverlays();
                Util.showNotify({title: 'Wormhole not saved', type: 'error'});
            });
        }

        /**
         * signature of a system, with what was just set in the Scanning module
         * @param sig       system data "wormholes" entry
         * @returns {Object}
         */
        applyPendingSigTypes(sig){
            let pending = RegionMap.getPending(this._pendingSigTypes, sig.id);
            return pending ? Object.assign({}, sig,
                RegionMap.getStageStamps(sig.connectionType || [], pending.types, pending.time),
                {connectionType: pending.types}) : sig;
        }

        /**
         * edit not yet in the map data, dropped after pendingTypesTime
         * @param pendingMap    id => {time, ...}
         * @param id
         * @returns {Object|undefined}
         */
        static getPending(pendingMap, id){
            let pending = pendingMap.get(id);
            if(pending && Date.now() - pending.time >= RegionMap.pendingTypesTime){
                pendingMap.delete(id);
                return;
            }
            return pending;
        }

        /**
         * timers of a stage just set here: they start now (the server sets the same on save)
         * @param oldTypes
         * @param newTypes
         * @param time      ms
         * @returns {{eolUpdated: (number|undefined), decayUpdated: (number|undefined)}}  only the changed ones
         */
        static getStageStamps(oldTypes, newTypes, time){
            let stamps = {};
            for(let type of newTypes){
                let stage = RegionMap.whStages[type];
                if(stage && !oldTypes.includes(type)){
                    stamps[stage.updated] = Math.floor(time / 1000);
                }
            }
            return stamps;
        }

        /**
         * connection changed in the Scanning module: save it with the next map update, show it right away (the map data has it
         * after that update, see getMapData())
         * @param connection    jsPlumb connection
         */
        setPendingTypes(connection){
            MapUtil.markAsChanged(connection);
            this._pendingTypes.set(connection.getParameter('connectionId'), {
                types: connection.getType().filter(RegionMap.isCardType), scope: connection.scope, time: Date.now()
            });
            this.drawOverlays();
        }

        getMapElement(){
            let container = this._map ? this._map.getContainer() : null;
            return container ? $(container)[0] || null : null;
        }

        /**
         * name of the region, '' while it is loading
         * @returns {string}
         */
        get regionName(){
            return (this._regionData || {}).name || '';
        }

        /**
         * stargate links of the region as neighbours (EVE system IDs, both directions), built once
         * @returns {Map<number, Set<number>>}
         */
        getStargateNeighbours(){
            if(!this._stargateNeighbours && this._regionData){
                this._stargateNeighbours = RegionMap.addNeighbours(new Map(), this.getStargateLinks());
            }
            return this._stargateNeighbours || new Map();
        }

        /**
         * stargate links of the region (EVE system IDs, also to border systems of other regions)
         * -> a region map has no stargate connections, "nearby" pilots (map.js) need them for the jump distance
         * @returns {Array} [[systemId, systemId], ...] or [] while the region is loading
         */
        getStargateLinks(){
            return this._regionData ? this._regionData.links : [];
        }

        /**
         * EVE systemIds of the systems in the region view (region and border systems)
         * -> "nearby" pilots (map.js): everyone in the region, also in systems that are not on the map
         * @returns {number[]}  [] while the region is loading
         */
        getRegionSystemIds(){
            return this._regionData ? this._regionData.systems.map(system => system.id) : [];
        }

        get regionId(){
            return this._regionId;
        }

        /**
         * k-space systems of the map in other regions (e.g. allied space)
         * -> requested with the region: the server keeps those that stargates connect to the region
         * @param mapData   see getMapData()
         * @returns {number[]}  sorted
         */
        getExtraIds(mapData){
            return [...mapData.systems.entries()]
                .filter(([systemId, systemData]) => systemId >= 30000000 && systemId < 31000000 &&
                    parseInt(Util.getObjVal(systemData, 'region.id')) !== parseInt(this._regionId))
                .map(([systemId]) => systemId)
                .sort((a, b) => a - b);
        }

        /**
         * map systems in other regions changed -> reload the region with them, redraw if the drawn systems change
         * -> a chain of extra systems starts at a border system: without one, the region alone (cached) is enough
         * @param mapData   see getMapData()
         */
        updateExtraSystems(mapData){
            let extraIds = this.getExtraIds(mapData);
            let key = extraIds.join(',');
            if(key === this._extraKey){
                return;
            }
            this._extraKey = key;
            let outside = new Set(this._regionData.systems.filter(system => system.border || system.extra).map(system => system.id));
            let requestIds = extraIds.some(id => outside.has(id)) ? extraIds : [];
            RegionMap.getRegionData(this._regionId, 0, requestIds).then(regionData => {
                if(this._destroyed || key !== this._extraKey){
                    return;
                }
                if(!regionData || !regionData.id){
                    this._extraKey = null;  // request failed -> try again with the next draw
                    return;
                }
                let drawnKey = RegionMap.getExtraKey(regionData);
                this._regionData = regionData;
                if(drawnKey !== this._drawnExtraKey){
                    this._stargateNeighbours = null;
                    this.drawRegion();
                }
            });
        }

        /**
         * @param regionData
         * @returns {string}    drawn extra systems (other regions)
         */
        static getExtraKey(regionData){
            return regionData.systems.filter(system => system.extra).map(system => system.id).join(',');
        }

        /**
         * @returns {boolean}
         */
        isVisible(){
            if(!this._wrapperEl.isConnected){
                // map tab got removed
                this.destroy();
                return false;
            }
            return !!this._wrapperEl.offsetParent && !this._areaEl.classList.contains(RegionMap.standardViewClass);
        }

        /**
         * map data changed -> redraw dynamic data
         * @param map   jsPlumb instance
         */
        update(map){
            this._map = map || this._map;
            if(this._layout){
                this.drawOverlays();
            }
        }

        /**
         * remove region view (map deleted, regionId changed)
         */
        destroy(){
            this._destroyed = true;
            this.setSystemWormholes(null);
            if(RegionMap.instances.get(parseInt(this._mapId)) === this){
                RegionMap.instances.delete(parseInt(this._mapId));
            }
            clearInterval(this._interval);
            clearTimeout(this._relayoutTimer);
            $(document).off(this._followEvent);
            if(this._resizeObserver){
                this._resizeObserver.disconnect();
            }
            this._areaEl.classList.remove(RegionMap.standardViewClass);
            for(let [type, listener] of Object.entries(this._guardListeners || {})){
                this._areaEl.removeEventListener(type, listener, {capture: true});
            }
            if(this._areaObserver){
                this._areaObserver.disconnect();
            }
            document.removeEventListener('pointerdown', this._outsideListener, {capture: true});
            if(this._tabBarEl){
                $(this._tabBarEl).off(`shown.bs.tab.pfRegionMap${this._mapId}`);
            }
            this._tabToolEls.forEach(el => el.remove());
            this._wrapperEl.remove();
            this._floatingToolsEl.remove();
        }

        /**
         * tools next to the map tabs (info | standard view, fit, maximize, legend | share)
         * -> into the tab bar (before the "add" tab), or floating on the map while it is maximized (the tab bar is covered)
         * -> shown while the tab of this map is shown
         */
        attachTabTools(){
            let tabBarEl = document.querySelector('.' + Util.config.mapTabBarClass);
            if(tabBarEl && tabBarEl !== this._tabBarEl){
                if(this._tabBarEl){
                    $(this._tabBarEl).off(`shown.bs.tab.pfRegionMap${this._mapId}`);
                }
                this._tabBarEl = tabBarEl;
                $(tabBarEl).on(`shown.bs.tab.pfRegionMap${this._mapId}`, () => this.attachTabTools());
            }
            // all tools in the tab bar, before the add/settings tabs. Maximized: the map actions float on the map
            if(this._tabBarEl && this._tabToolEls[0].parentNode !== this._tabBarEl){
                let beforeEl = this._tabBarEl.querySelector(':scope > .noSort');
                this._tabToolEls.forEach(el => this._tabBarEl.insertBefore(el, beforeEl));
            }
            let maximized = this.isMaximized();
            let mapToolsParentEl = maximized ? this._floatingToolsEl : this._tabBarEl;
            if(mapToolsParentEl && this._mapToolEls[0].parentNode !== mapToolsParentEl){
                this.closeDropdowns();
                let beforeEl = maximized ? null : this._shareEl;
                this._mapToolEls.forEach(el => mapToolsParentEl.insertBefore(el, beforeEl));
            }
            // features: right before the layout settings tab (added after the map tabs). Maximized: floats, too
            let settingsEl = this._tabBarEl && this._tabBarEl.querySelector(':scope > li > a[data-tab-type="settings"]');
            let featuresBeforeEl = maximized || !settingsEl ? null : settingsEl.parentNode;
            // -> other region maps (hidden) have their features tool there, too: any order
            if(mapToolsParentEl && (this._featuresEl.parentNode !== mapToolsParentEl ||
                (featuresBeforeEl && this._featuresEl.nextElementSibling !== featuresBeforeEl &&
                    !this._featuresEl.nextElementSibling.classList.contains(RegionMap.featuresToolClass)))){
                mapToolsParentEl.insertBefore(this._featuresEl, featuresBeforeEl);
            }
            this.updateTabTools();
        }

        /**
         * @returns {boolean}   map area expanded to the browser window (see MapUtil.toggleMapMaximized())
         */
        isMaximized(){
            return !!MapUtil.config.mapAreaMaximizedClass && this._areaEl.classList.contains(MapUtil.config.mapAreaMaximizedClass);
        }

        /**
         * tab tools: shown with this map's tab, state of maximize
         */
        updateTabTools(){
            let paneEl = this._areaEl.closest('.' + Util.config.mapTabContentClass);
            let shown = !!paneEl && paneEl.classList.contains('active');
            this._tabToolEls.forEach(el => el.classList.toggle('hidden', !shown));
            if(!shown){
                this.closeDropdowns();
                return;
            }

            let maximized = this.isMaximized();
            if(this._maximizeEl){
                this._maximizeIconEl.setAttribute('d', maximized ? RegionMap.restoreIconPath : RegionMap.maximizeIconPath);
            }
        }

        /**
         * dropdown of the view tool: wormholes (default) or site groups, any number of them
         * @returns {HTMLDivElement}
         */
        static newViewMenu(){
            let menuEl = Object.assign(document.createElement('div'), {className: 'pf-region-map-viewmenu pf-region-map-dropdown'});
            let option = (group, icon, label) => {
                let buttonEl = Object.assign(document.createElement('button'), {type: 'button'});
                buttonEl.dataset.group = group;
                buttonEl.innerHTML = `<i class="fas fa-fw ${icon}"></i> ${label}<span class="pf-region-map-viewcount"></span>`;
                menuEl.append(buttonEl);
            };
            option('', RegionMap.wormholeViewIcon, 'Wormholes');
            menuEl.append(document.createElement('hr'));
            RegionMap.siteGroups.forEach(group => option(group.key, group.icon, `${group.label} sites`));
            return menuEl;
        }

        /**
         * show the sites of one group instead of wormholes
         * @param key   RegionMap.siteGroups key, '': wormhole view
         */
        setSiteGroup(key){
            let group = RegionMap.siteGroups.find(siteGroup => siteGroup.key === key);
            this._siteGroup = group ? group.key : '';
            if(this._wrapperEl){
                this._wrapperEl.classList.toggle('pf-region-map-siteview', !!group);
            }
            this._viewEl.firstChild.firstChild.className = `fas fa-fw ${group ? group.icon : RegionMap.wormholeViewIcon}`;
            this._viewEl.firstChild.setAttribute('aria-label', `View: ${group ? `${group.label} sites` : 'Wormholes'}`);
            this._viewEl.classList.toggle(RegionMap.toolOnClass, !!group);
            for(let buttonEl of this._viewMenuEl.querySelectorAll('button')){
                buttonEl.classList.toggle('active', buttonEl.dataset.group === this._siteGroup);
            }
            if(this._layout && !this._destroyed){
                this.drawOverlays();
            }
        }

        /**
         * dropdown of the features tool: a checkbox for each part of the region view that can be hidden
         * @returns {HTMLDivElement}
         */
        static newFeaturesMenu(){
            let menuEl = Object.assign(document.createElement('div'), {className: 'pf-region-map-viewmenu pf-region-map-featuresmenu pf-region-map-dropdown'});
            let icons = RegionMap.getIconBuilders();
            for(let {key, label, icon} of RegionMap.features){
                let buttonEl = Object.assign(document.createElement('button'), {type: 'button'});
                buttonEl.dataset.feature = key;
                buttonEl.setAttribute('role', 'checkbox');
                buttonEl.innerHTML = `<i class="far fa-fw"></i><span class="pf-region-map-featureicon">${icon(icons)}</span>${label}`;
                menuEl.append(buttonEl);
            }
            return menuEl;
        }

        /**
         * @param keys  RegionMap.features keys that are not shown
         */
        setHiddenFeatures(keys){
            this._hiddenFeatures = new Set(RegionMap.features.map(feature => feature.key).filter(key => keys.includes(key)));
            for(let buttonEl of this._featuresMenuEl.querySelectorAll('button')){
                let shown = this.isFeatureShown(buttonEl.dataset.feature);
                buttonEl.setAttribute('aria-checked', String(shown));
                buttonEl.firstChild.classList.toggle('fa-check-square', shown);
                buttonEl.firstChild.classList.toggle('fa-square', !shown);
            }
            // pip: number of shown features
            this._featuresEl.firstChild.dataset.badge = String(RegionMap.features.length - this._hiddenFeatures.size);
            // highlighted: something is hidden
            this._featuresEl.classList.toggle(RegionMap.toolOnClass, this._hiddenFeatures.size > 0);
            if(this._layout && !this._destroyed){
                this.drawOverlays();
            }
        }

        /**
         * @param key   RegionMap.features key
         * @returns {boolean}
         */
        isFeatureShown(key){
            return !this._hiddenFeatures.has(key);
        }

        /**
         * number of entries behind each view option: wormholes, valuable sites of each group
         * @param counts    view option key ('': wormholes) => number
         */
        setViewCounts(counts){
            for(let buttonEl of this._viewMenuEl.querySelectorAll('button')){
                buttonEl.querySelector('.pf-region-map-viewcount').textContent = counts[buttonEl.dataset.group] || 0;
            }
        }

        /**
         * valuable sites of a system in one group, one entry per name (see RegionMap.siteKinds)
         * -> age: since the site changed or the system was last scanned, older than siteMaxAge: not shown
         * @param systemData
         * @param key       RegionMap.siteGroups key
         * @returns {{kind: Object, label: string, count: number, age: number}[]}
         */
        static getSiteRows(systemData, key){
            let now = Date.now() / 1000;
            let lastScanned = Util.getObjVal(systemData || {}, 'lastScanned') || 0;
            let sites = (Util.getObjVal(systemData || {}, 'sites') || []).map(site => ({
                groupId: site.groupId,
                name: site.name,
                age: Math.max(0, now - Math.max(site.updated, lastScanned))
            })).filter(site => site.age < RegionMap.siteMaxAge);

            let rows = new Map();       // label => row, in the order of siteKinds
            for(let kind of RegionMap.siteKinds){
                if(!kind.groups.includes(key)){
                    continue;
                }
                let groupIds = RegionMap.siteGroups.find(group => group.key === key).ids;
                for(let site of sites){
                    let found = groupIds.includes(site.groupId) && site.name.match(kind.match);
                    if(found){
                        let label = kind.label || found[0].trim().replace(/\s+site$/i, '');
                        let row = rows.get(label) || {kind, label, count: 0, age: Infinity};
                        row.count++;
                        row.age = Math.min(row.age, site.age);
                        rows.set(label, row);
                    }
                }
            }
            return [...rows.values()];
        }

        /**
         * site card, one row per site name: shape of the group in its color (ore: color of the ore), name, age
         * and a bar with the time left until the row gets hidden
         * -> gold border: at least one top site
         * @param rows  see getSiteRows()
         * @param title system name
         * @returns {SVGGElement}   drawn from y = 0, centered at x = 0, with pfW, pfH
         */
        static newSiteCard(rows, title){
            let pad = 5, titleH = 14, rowH = 15, iconW = 12, gap = 8;
            let items = rows.map(row => {
                let name = row.label + (row.count > 1 ? ` ×${row.count}` : '');
                let age = RegionMap.formatAge(row.age);
                // bold names are wider than the measured font
                return {row, name, age, w: iconW + RegionMap.getTextWidth(name, 9) * 1.1 + gap + RegionMap.getTextWidth(age, 8)};
            });
            let w = Math.ceil(pad * 2 + Math.max(RegionMap.getTextWidth(title, 10) * 1.1, ...items.map(item => item.w)));
            let h = pad * 2 + titleH + rows.length * rowH - 2;
            let left = -w / 2;

            let cardEl = svgEl('g', {class: 'pf-region-map-sitecard' +
                (rows.some(row => row.kind.top) ? ' pf-region-map-sitecard-top' : '')});
            cardEl.append(svgEl('rect', {class: 'pf-region-map-sitecard-bg', x: left, width: w, height: h, rx: 4}));
            let text = (cls, x, y, content, attrs = {}) => {
                let el = svgEl('text', Object.assign({class: cls, x, y}, attrs));
                el.textContent = content;
                cardEl.append(el);
            };
            text('pf-region-map-sitecard-title', 0, pad + 8, title, {'text-anchor': 'middle'});
            items.forEach(({row, name, age}, i) => {
                let y = pad + titleH + i * rowH;
                let timeLeft = 1 - row.age / RegionMap.siteMaxAge;
                let level = timeLeft > 2 / 3 ? 'fresh' : (timeLeft > 1 / 3 ? 'mid' : 'late');
                let barW = w - 2 * pad;
                cardEl.append(svgEl('path', {
                    class: `pf-region-map-sitecard-icon pf-region-map-sitecolor-${row.kind.color}`,
                    d: RegionMap.siteShapes[row.kind.shape],
                    transform: `translate(${left + pad + 4.5},${y + 5})`
                }));
                text(row.kind.top ? 'pf-region-map-sitecard-name-top' : '', left + pad + iconW, y + 8, name);
                text(`pf-region-map-sitecard-age pf-region-map-timefill-${level}`, left + w - pad, y + 8, age, {'text-anchor': 'end'});
                cardEl.append(
                    svgEl('rect', {class: 'pf-region-map-sitecard-track', x: left + pad, y: y + 11, width: barW, height: 2, rx: 1}),
                    svgEl('rect', {class: `pf-region-map-sitecard-fill pf-region-map-timefill-${level}`,
                        x: left + pad, y: y + 11, width: barW * timeLeft, height: 2, rx: 1})
                );
            });
            cardEl.pfW = w;
            cardEl.pfH = h;
            return cardEl;
        }

        /**
         * sample site card for the legend
         * @returns {string}    svg
         */
        static getLegendSiteCard(){
            let kind = label => RegionMap.siteKinds.find(siteKind => siteKind.label === label);
            let cardEl = RegionMap.newSiteCard([
                {kind: kind('Phased Field'), label: 'Phased Field', count: 1, age: 3 * 3600},
                {kind: kind('L Kylixium'), label: 'L Kylixium', count: 2, age: 50 * 3600}
            ], 'G-5EN2');
            return `<svg class="pf-region-map-legend-card" width="${cardEl.pfW * 1.2}" height="${cardEl.pfH * 1.2}" ` +
                `viewBox="${-cardEl.pfW / 2} 0 ${cardEl.pfW} ${cardEl.pfH}">${cardEl.outerHTML}</svg>`;
        }

        /**
         * (re)build the site card of a system, instead of its name labels
         * -> part of the label block: placed (with a leader line) by placeLabels()
         * @param node
         * @param rows  see getSiteRows()
         */
        setSiteCard(node, rows){
            node.labelBlockEl.querySelectorAll('.pf-region-map-sitecard').forEach(el => el.remove());
            if(rows.length){
                node.labelBlockEl.append(RegionMap.newSiteCard(rows, node.system.name));
                this._nodeLayerEl.append(node.el);      // drawn above the other systems
            }
            node.el.classList.toggle('pf-region-map-node-sites', rows.length > 0);
        }

        /**
         * close the dropdowns: view, features, legend (tools hidden or moved, click outside)
         * @param targetEl  clicked element: the dropdown of the tool that holds it stays open
         */
        closeDropdowns(targetEl = null){
            if(!targetEl || !this._viewEl.contains(targetEl)){
                this._viewMenuEl.classList.remove('in');
            }
            if(!targetEl || !this._featuresEl.contains(targetEl)){
                this._featuresMenuEl.classList.remove('in');
            }
            if(targetEl && this._legendButtonEl.contains(targetEl)){
                return;
            }
            this._legendEl.classList.remove('in');
            this._legendButtonEl.classList.remove(RegionMap.toolOnClass);
        }

        // layout -----------------------------------------------------------------------------------------------------

        /**
         * calculate node positions
         * -> CCP's schematic 2D positions (in-game 2D map layout) if available, else the real positions (top view)
         * -> scaled so that systems are ~70px apart, then pushed apart where labels would overlap
         * @param regionData
         * @returns {{nodes: Map, width: number, height: number}}
         */
        static getLayout(regionData){
            let nodes = new Map();
            let inner = regionData.systems.filter(s => !s.border && !s.extra);
            let use2d = inner.every(s => typeof s.x2d === 'number' && typeof s.y2d === 'number');
            let posX = s => use2d ? s.x2d : s.x;
            let posY = s => use2d ? -s.y2d : -s.z;

            // median distance to the nearest system -> scale
            let nearest = inner.map(a => Math.min(...inner.filter(b => b !== a).map(b => Math.hypot(posX(a) - posX(b), posY(a) - posY(b)))));
            nearest = nearest.filter(d => d > 0 && isFinite(d)).sort((a, b) => a - b);
            let median = nearest.length ? nearest[Math.floor(nearest.length / 2)] : 1;
            let scale = RegionMap.systemSpacing / median;

            let minX = Math.min(...inner.map(posX));
            let minY = Math.min(...inner.map(posY));

            let addNode = (system, x, y) => nodes.set(system.id, {
                system: system,
                border: !!system.border,
                // dots have a fixed screen size -> keep systems apart by a part of the system spacing
                w: RegionMap.systemSpacing * 0.55,
                h: RegionMap.systemSpacing * 0.55,
                x0: x, y0: y,
                x: x, y: y
            });

            for(let system of inner){
                addNode(system, (posX(system) - minX) * scale, (posY(system) - minY) * scale);
            }

            // extra systems (other regions, e.g. allied space): the 2D layout is one map of all regions -> their real
            // spot next to the region, each region moved closer as one block (in-game gaps between regions are wide)
            // -> before the border systems, so those make room for them
            let extraRest = [];
            let extraGroups = new Map();    // regionId => systems
            for(let system of regionData.systems.filter(s => s.extra)){
                if(use2d && typeof system.x2d === 'number' && typeof system.y2d === 'number'){
                    if(!extraGroups.has(system.region.id)){
                        extraGroups.set(system.region.id, []);
                    }
                    extraGroups.get(system.region.id).push(system);
                }else{
                    extraRest.push(system);
                }
            }
            let innerNodes = [...nodes.values()];
            let mean = values => values.reduce((sum, value) => sum + value, 0) / values.length;
            let centerX = mean(innerNodes.map(node => node.x0));
            let centerY = mean(innerNodes.map(node => node.y0));
            for(let group of extraGroups.values()){
                let points = group.map(system => [(posX(system) - minX) * scale, (posY(system) - minY) * scale]);
                let dirX = centerX - mean(points.map(point => point[0]));
                let dirY = centerY - mean(points.map(point => point[1]));
                let dirLength = Math.hypot(dirX, dirY) || 1;
                let placed = [...nodes.values()];
                let isClear = (tx, ty) => points.every(([x, y]) => placed.every(node =>
                    Math.hypot(x + tx - node.x0, y + ty - node.y0) >= RegionMap.systemSpacing * 1.2));
                let shift = 0;
                while(shift < dirLength && isClear((shift + 10) * dirX / dirLength, (shift + 10) * dirY / dirLength)){
                    shift += 10;
                }
                group.forEach((system, i) => addNode(system,
                    points[i][0] + shift * dirX / dirLength, points[i][1] + shift * dirY / dirLength));
            }

            // border systems (other regions): short step from their gate system, in their real direction
            // -> if that spot is crowded (near other systems or on top of stargate lines), try nearby angles
            //    and longer steps, pick the closest free spot (like RIFT)
            let spacing = RegionMap.systemSpacing;
            let segments = regionData.links
                .filter(([a, b]) => nodes.has(a) && nodes.has(b))
                .map(([a, b]) => [nodes.get(a), nodes.get(b)]);
            let distToSegment = (px, py, ax, ay, bx, by) => {
                let dx = bx - ax, dy = by - ay;
                let lenSq = dx * dx + dy * dy;
                let t = lenSq ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq)) : 0;
                return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
            };

            let getGate = system => {
                let link = regionData.links.find(([a, b]) => (a === system.id && nodes.has(b)) || (b === system.id && nodes.has(a)));
                return link ? nodes.get(link[0] === system.id ? link[1] : link[0]) : null;
            };
            let place = (system, gate, dx, dy) => {
                let baseAngle = Math.atan2(dy, dx);

                let best = null;
                for(let factor of [1, 1.4, 1.8]){
                    for(let step = -8; step <= 8; step++){
                        let angle = baseAngle + step * Math.PI / 12; // 15° steps, up to ±120°
                        let x = gate.x0 + Math.cos(angle) * spacing * factor;
                        let y = gate.y0 + Math.sin(angle) * spacing * factor;
                        let free = true;
                        for(let other of nodes.values()){
                            if(other === gate){
                                continue;
                            }
                            // spot near another system, or new gate line passing close to one
                            if(
                                Math.hypot(x - other.x0, y - other.y0) < spacing * 0.75 ||
                                distToSegment(other.x0, other.y0, gate.x0, gate.y0, x, y) < spacing * 0.35
                            ){
                                free = false;
                                break;
                            }
                        }
                        if(free){
                            // spot on top of a stargate line, or too close in angle to another line of the gate system
                            free = !segments.some(([a, b]) => {
                                if(a === gate || b === gate){
                                    let other = a === gate ? b : a;
                                    let diff = Math.abs(Math.atan2(other.y0 - gate.y0, other.x0 - gate.x0) - angle) % (2 * Math.PI);
                                    return Math.min(diff, 2 * Math.PI - diff) < Math.PI / 5; // 36°
                                }
                                return distToSegment(x, y, a.x0, a.y0, b.x0, b.y0) < spacing * 0.4;
                            });
                        }
                        let cost = Math.abs(step) + (factor - 1) * 10;
                        if(free && (!best || cost < best.cost)){
                            best = {x, y, cost};
                        }
                    }
                }
                if(!best){
                    best = {x: gate.x0 + Math.cos(baseAngle) * spacing, y: gate.y0 + Math.sin(baseAngle) * spacing};
                }
                addNode(system, best.x, best.y);
                segments.push([gate, nodes.get(system.id)]);
            };

            for(let system of regionData.systems.filter(s => s.border)){
                let gate = getGate(system);
                if(gate){
                    let hasPos = typeof system.x2d === 'number' || !use2d;
                    place(system, gate, hasPos ? posX(system) - posX(gate.system) : 0, hasPos ? posY(system) - posY(gate.system) : -1);
                }
            }

            // extra systems without a 2D position: one by one from a placed neighbour, in their real direction
            for(let placedAny = true; placedAny;){
                placedAny = false;
                extraRest = extraRest.filter(system => {
                    let gate = getGate(system);
                    if(gate){
                        place(system, gate, system.x - gate.system.x, gate.system.z - system.z);
                        placedAny = true;
                    }
                    return !gate;
                });
            }

            // overlap removal (+ weak pull back to the original position)
            let list = [...nodes.values()];
            let gap = 4;
            for(let iteration = 0; iteration < 200; iteration++){
                let moved = false;
                for(let i = 0; i < list.length; i++){
                    let a = list[i];
                    for(let j = i + 1; j < list.length; j++){
                        let b = list[j];
                        let dx = b.x - a.x;
                        let dy = b.y - a.y;
                        let overlapX = (a.w + b.w) / 2 + gap - Math.abs(dx);
                        let overlapY = (a.h + b.h) / 2 + gap - Math.abs(dy);
                        if(overlapX > 0 && overlapY > 0){
                            moved = true;
                            if(overlapX / (a.w + b.w) < overlapY / (a.h + b.h)){
                                let push = overlapX / 2 * (dx < 0 ? -1 : 1) || overlapX / 2;
                                a.x -= push; b.x += push;
                            }else{
                                let push = overlapY / 2 * (dy < 0 ? -1 : 1) || overlapY / 2;
                                a.y -= push; b.y += push;
                            }
                        }
                    }
                }
                for(let node of list){
                    node.x += (node.x0 - node.x) * 0.02;
                    node.y += (node.y0 - node.y) * 0.02;
                }
                if(!moved && iteration > 5){
                    break;
                }
            }

            // normalize to a 0/0 origin with padding
            let pad = 50;
            let left = Math.min(...list.map(n => n.x - n.w / 2));
            let top = Math.min(...list.map(n => n.y - n.h / 2));
            for(let node of list){
                node.x = Math.round(node.x - left + pad);
                node.y = Math.round(node.y - top + pad);
            }

            return {
                nodes: nodes,
                width: Math.max(...list.map(n => n.x + n.w / 2)) + pad,
                height: Math.max(...list.map(n => n.y + n.h / 2)) + pad
            };
        }

        /**
         * security level class (in-game colors, like RIFT and the in-game map)
         * -> in-game rounding: one decimal, but any positive trueSec below 0.05 shows as 0.1
         * @param trueSec
         * @returns {string}
         */
        static getSecClass(trueSec){
            let level = (trueSec > 0 && trueSec < 0.05) ? 1 : Math.round(trueSec * 10);
            return `pf-region-map-sec-${Math.min(10, Math.max(0, level))}`;
        }

        // drawing ----------------------------------------------------------------------------------------------------

        /**
         * draw region systems and stargate links
         */
        drawRegion(){
            let regionData = this._regionData;
            let oldLayout = this._layout;
            this._layout = RegionMap.getLayout(regionData);
            this._drawnExtraKey = RegionMap.getExtraKey(regionData);
            let nodes = this._layout.nodes;

            this._linkLayerEl.replaceChildren();
            this._nodeLayerEl.replaceChildren();
            this._whLayerEl.replaceChildren();
            this._siteLeaderLayerEl.replaceChildren();

            for(let node of nodes.values()){
                node.angles = [];
            }
            this._gateSegments = [];        // stargate lines {a, b} (nodes): obstacles for wormhole lines and tags
            for(let [sourceId, targetId] of regionData.links){
                let a = nodes.get(sourceId);
                let b = nodes.get(targetId);
                this._gateSegments.push({a, b});
                a.angles.push(Math.atan2(b.y - a.y, b.x - a.x));
                b.angles.push(Math.atan2(a.y - b.y, a.x - b.x));
                // colored like the system inside the region (or the lower security end)
                let colorNode = a.border ? b : (b.border ? a : (a.system.trueSec <= b.system.trueSec ? a : b));
                let cls = ['pf-region-map-link', RegionMap.getSecClass(colorNode.system.trueSec)];
                if(a.border || b.border){
                    cls.push('pf-region-map-link-border');
                }else if(a.system.constellation.id !== b.system.constellation.id){
                    cls.push('pf-region-map-link-constellation');
                }
                this._linkLayerEl.append(svgEl('line', {x1: a.x, y1: a.y, x2: b.x, y2: b.y, class: cls.join(' ')}));
            }

            for(let node of nodes.values()){
                let system = node.system;
                let groupEl = svgEl('g', {
                    class: ['pf-region-map-node', node.border ? 'pf-region-map-node-border' : '', RegionMap.getSecClass(system.trueSec)].join(' ').trim(),
                    transform: this.getNodeTransform(node),
                    'data-id': system.id
                });

                // labels (name, region of border systems) -> one block, placed by placeLabels()
                let labelBlockEl = svgEl('g', {class: 'pf-region-map-labelblock'});
                let labelEl = svgEl('text', {class: 'pf-region-map-label', y: RegionMap.dotRadius + 14, 'text-anchor': 'middle'});
                labelEl.textContent = system.name;
                labelBlockEl.append(labelEl);
                if(node.border || system.extra){
                    let regionEl = svgEl('text', {class: 'pf-region-map-label pf-region-map-label-region', y: RegionMap.dotRadius + 25, 'text-anchor': 'middle'});
                    regionEl.textContent = system.region.name;
                    labelBlockEl.append(regionEl);
                }
                // signatures still to scan (text set by drawOverlays())
                let scanEl = svgEl('text', {
                    class: 'pf-region-map-label pf-region-map-label-scan',
                    y: RegionMap.dotRadius + 25,
                    'text-anchor': 'middle'
                });
                labelBlockEl.append(scanEl);
                node.scanLabelEl = scanEl;
                node.labelBlockEl = labelBlockEl;

                // wormhole icon inside the dot (shown by drawOverlays())
                let iconsEl = svgEl('g', {class: 'pf-region-map-icons'});
                iconsEl.innerHTML = RegionMap.getIconsSvg();

                groupEl.append(
                    // soft glow behind systems with wormholes (shown by drawOverlays())
                    svgEl('circle', {class: 'pf-region-map-halo', r: RegionMap.dotRadius + 7}),
                    svgEl('circle', {class: 'pf-region-map-ring', r: RegionMap.dotRadius + 4}),
                    svgEl('circle', {class: 'pf-region-map-dot', r: RegionMap.dotRadius}),
                    iconsEl,
                    labelBlockEl
                );

                node.el = groupEl;
                this._nodeLayerEl.append(groupEl);
            }

            // redraw (extra systems changed): keep the view on the same systems (the layout origin can move)
            let refId = (oldLayout && this._viewBox) ? [...oldLayout.nodes.keys()].find(id => nodes.has(id)) : 0;
            if(refId){
                let shiftX = nodes.get(refId).x - oldLayout.nodes.get(refId).x;
                let shiftY = nodes.get(refId).y - oldLayout.nodes.get(refId).y;
                let view = this._viewBox;
                this.setViewBox(view.x + shiftX, view.y + shiftY, view.w, view.h);
            }else{
                this.fitView();
                // the size did not change since the region loaded (no resize event): show the stored view now
                let rect = this._svgEl.getBoundingClientRect();
                if(!this._sized && rect.width && rect.height){
                    this._sized = true;
                    this.restoreView();
                }
            }
            this.drawOverlays();
        }

        /**
         * public Thera and Turnur connections (EVE-Scout), drawn as wormholes
         */
        loadEveScout(){
            if(!this._regionData || document.hidden || !this.isFeatureShown('eveScout')){
                return;
            }
            RegionMap.getEveScoutConnections().then(connections => {
                if(this._destroyed || connections === this._eveScout){
                    return;
                }
                this._eveScout = connections;
                if(this.isVisible()){
                    this.drawOverlays();
                }
            });
        }

        /**
         * shared by all region maps, requested again after RegionMap.eveScoutRefreshInterval
         * -> a failed request keeps the last list
         * @returns {Promise<Object[]>}
         */
        static getEveScoutConnections(){
            let cached = RegionMap._eveScoutCache;
            if(cached && Date.now() - cached.time < RegionMap.eveScoutRefreshInterval){
                return cached.promise;
            }
            let entry = {time: Date.now(), last: cached ? cached.last : []};
            let get = path => Util.request('GET', path)
                .then(payload => (Array.isArray(payload.data) ? payload.data : []).map(data =>
                    Object.assign({fetched: entry.time / 1000}, data)));
            entry.promise = Promise.all([get('SystemThera'), get('SystemTurnur')])
                .then(lists => entry.last = [].concat(...lists))
                .catch(() => entry.last);
            RegionMap._eveScoutCache = entry;
            return entry.promise;
        }

        /**
         * EVE-Scout connections that touch the drawn systems and are not mapped (same two systems)
         * @param mapData   see getMapData()
         * @returns {{connections: Object[], rows: Map<number, Object[]>}}  connections like getMapData(),
         *     rows: CCP systemId => wormhole rows like getWormholes()
         */
        getEveScoutWormholes(mapData){
            let connections = [];
            let rows = new Map();
            if(!this.isFeatureShown('eveScout')){
                return {connections, rows};
            }
            let nodes = this._layout.nodes;
            let mapped = new Set(mapData.connections.map(connection =>
                [connection.source.systemId, connection.target.systemId].sort().join('-')));
            let toSystem = data => mapData.systems.get(data.id) || {
                systemId: data.id,
                name: data.name,
                security: RegionMap.getEveScoutSecurity(data)
            };

            for(let data of (this._eveScout || [])){
                let ids = [data.source.id, data.target.id];
                if(!ids.some(id => nodes.has(id)) || mapped.has([...ids].sort().join('-'))){
                    continue;
                }
                let connection = {
                    id: -data.id,       // never the id of a map connection
                    created: data.created.created,
                    scope: 'wh',
                    types: data.type,
                    source: toSystem(data.source),
                    target: toSystem(data.target),
                    eveScout: true
                };
                connections.push(connection);

                for(let [systemId, signature] of [[data.source.id, data.sourceSignature], [data.target.id, data.targetSignature]]){
                    if(!rows.has(systemId)){
                        rows.set(systemId, []);
                    }
                    rows.get(systemId).push(RegionMap.getEveScoutRow(connection, systemId, signature, data, mapData));
                }
            }
            return {connections, rows};
        }

        /**
         * @param data  EVE-Scout system
         * @returns {string}    security label, '' if unknown (wormhole class)
         */
        static getEveScoutSecurity(data){
            if(data.id === RegionMap.theraSystemId){
                return 'C12';
            }
            if(data.id >= 31000000){
                return '';
            }
            return data.system_class >= 0.45 ? 'H' : (data.system_class > 0 ? 'L' : '0.0');
        }

        /**
         * @returns {Object}    same as getWormholes() rows, not editable
         */
        static getEveScoutRow(connection, systemId, signature, data, mapData){
            let row = RegionMap.getConnectionWormhole(connection, systemId, mapData);
            let now = Date.now() / 1000;
            let type = (signature.type && signature.type.name) || '';
            Object.assign(row, {
                name: (signature.name || '').toLowerCase(),
                connectionId: connection.id,
                eveScout: true,
                unlinked: false,
                type
            });
            // EVE-Scout knows the hours left
            if(typeof data.estimatedEol === 'number'){
                let left = data.estimatedEol * 3600 - (now - data.fetched);
                let typeHours = parseFloat(Util.getObjVal(Init.wormholes, `${type}.maxStableTime`)) || RegionMap.whDefaultLifetime;
                Object.assign(row, {
                    used: RegionMap.getTimeUsed(left, Math.max(left, typeHours * 3600)),
                    timeEol: left < RegionMap.whEolTime,
                    closes: left > 0 ? Math.floor(now + left) : 0,
                    estimated: true,
                    state: left < RegionMap.whClosingTime ? 'closing' : row.state
                });
            }
            return row;
        }

        /**
         * recent kills for the kill frames (collected by the server), shared by all region maps
         * -> requested again after RegionMap.killRefreshInterval, sooner while the server is still collecting
         * -> nothing is requested while the browser tab is hidden (the server stops collecting when nobody asks)
         */
        loadKills(){
            if(!this._regionData || document.hidden){
                return;
            }
            RegionMap.getRecentKills().then(data => {
                // same response as last time: already drawn
                if(this._destroyed || data === this._killData){
                    return;
                }
                this._killData = data;
                if(this.isVisible()){
                    this.drawOverlays();
                }
            });
        }

        /**
         * @returns {Promise<{kills: Object<string, Object>, offset: number, ready: boolean}>}
         *          kills: systemId => unix times (server clock), offset: server - local clock (s)
         */
        static getRecentKills(){
            let cached = RegionMap._killCache;
            if(cached && Date.now() - cached.time < cached.maxAge){
                return cached.promise;
            }
            let entry = {time: Date.now(), maxAge: RegionMap.killRefreshInterval, last: cached ? cached.last : null};
            // jQuery AJAX: sends the character header of this tab
            entry.promise = Promise.resolve($.ajax({url: '/api/Killboard/recent', dataType: 'json'}))
                .then(data => {
                    if(!data.ready){
                        entry.maxAge = RegionMap.killRetryInterval;
                    }
                    entry.last = {kills: data.kills, offset: data.now - Date.now() / 1000, ready: data.ready};
                    return entry.last;
                })
                .catch(e => {
                    console.warn('recent kills', e.status);
                    // keep the last known kills until they are too old
                    return Object.assign({kills: {}, offset: 0}, entry.last, {ready: false});
                });
            RegionMap._killCache = entry;
            return entry.promise;
        }

        /**
         * kills the killboard module just got from the feed, shown before the next RegionMap.getRecentKills()
         * -> same rules as the server (KillFeed): no NPC kills, nothing older than RegionMap.killMaxAge
         * @param entries   feed entries {killmail_id, zkb, esi}
         */
        static addFeedKills(entries){
            let offset = RegionMap._killCache && RegionMap._killCache.last ? RegionMap._killCache.last.offset : 0;
            let cutoff = Date.now() / 1000 + offset - RegionMap.killMaxAge;
            for(let [killId, kill] of RegionMap._feedKills){
                if(kill.time <= cutoff){
                    RegionMap._feedKills.delete(killId);
                }
            }

            let added = false;
            entries.forEach(({killmail_id, zkb, esi}) => {
                let time = Date.parse(esi.killmail_time) / 1000;
                if(!(zkb && zkb.npc) && time > cutoff && !RegionMap._feedKills.has(killmail_id)){
                    RegionMap._feedKills.set(killmail_id, {systemId: esi.solar_system_id, time: time});
                    added = true;
                }
            });

            if(added){
                for(let regionMap of RegionMap.instances.values()){
                    if(regionMap.isVisible()){
                        regionMap.drawOverlays();
                    }
                }
            }
        }

        /**
         * kill times of the server and of the killboard feed, without counting a kill twice
         * -> the server sends no kill Ids: kills of a system are matched by their time
         * @param serverTimes   unix times from RegionMap.getRecentKills()
         * @param feedTimes     unix times from RegionMap.addFeedKills()
         * @returns {number[]}
         */
        static mergeKillTimes(serverTimes = [], feedTimes = []){
            // JSON_FORCE_OBJECT: lists arrive as objects
            let times = Object.values(serverTimes);
            let unmatched = times.slice();
            feedTimes.forEach(time => {
                let index = unmatched.indexOf(time);
                if(index < 0){
                    times.push(time);
                }else{
                    unmatched.splice(index, 1);
                }
            });
            return times;
        }

        /**
         * kill frame around a system dot: shown for kills within RegionMap.killMaxAge
         * @param node
         * @param times     unix times of the kills of this system (server clock)
         * @param offset    server - local clock (s)
         */
        setKillFrame(node, times = [], offset = 0){
            let el = node.el;
            let frameEl = el.querySelector('.pf-region-map-kill');
            let now = Date.now() / 1000 + offset;
            let recent = times.filter(time => now - time < RegionMap.killMaxAge);
            el.classList.toggle('pf-region-map-node-kill', recent.length > 0);
            if(!recent.length){
                if(frameEl){
                    frameEl.remove();
                }
                return;
            }
            if(!frameEl){
                frameEl = svgEl('g', {class: 'pf-region-map-kill'});
                frameEl.innerHTML = '<title></title>' + RegionMap.getKillSvg();
                el.insertBefore(frameEl, el.querySelector('.pf-region-map-ring'));
            }
            frameEl.setAttribute('transform', `scale(${1 + RegionMap.getKillPad(el) / RegionMap.joveRadius})`);
            let minutes = Math.max(0, Math.floor((now - Math.max(...recent)) / 60));
            let title = `${RegionMap.plural(recent.length, 'kill')} in the last ${RegionMap.killMaxAge / 60} min, ` +
                `latest ${minutes} min ago`;
            let titleEl = frameEl.querySelector('title');
            if(titleEl.textContent !== title){
                titleEl.textContent = title;
            }
        }

        /**
         * extra radius of a system's kill frame: wide around the Jove frame and the selected ring, else 0
         * @param el    system node
         * @returns {number}    drawing units
         */
        static getKillPad(el){
            let classes = el.classList;
            return classes.contains('pf-region-map-node-kill') &&
                (classes.contains('pf-region-map-node-jove') || classes.contains('pf-region-map-node-active')) ?
                RegionMap.killWideRadius - RegionMap.joveRadius : 0;
        }

        /**
         * svg of the kill frame: a red ring with four spikes (they spin, see _region_map.scss)
         * @returns {string}
         */
        static getKillSvg(){
            let r = RegionMap.joveRadius;
            let circle = RegionMap.getCirclePath(r);
            let point = (radius, degrees) => RegionMap.getPolarPoint(radius, degrees * Math.PI / 180);
            let spikes = [45, 135, 225, 315].map(angle =>
                `M${point(r, angle - 10)} L${point(r + 5, angle)} L${point(r, angle + 10)} Z`).join(' ');
            return `<path class="pf-region-map-kill-outline" d="${circle}"/>` +
                `<path class="pf-region-map-kill-ring" d="${circle}"/>` +
                `<path class="pf-region-map-kill-spikes" d="${spikes}"/>`;
        }

        /**
         * hull class of a ship type
         * -> ship groups of the types: Init.universeCategories (ships category, sent with the map init data)
         * @param typeId
         * @returns {string}    hull class (see RegionMap.shapes), unknown
         */
        static getHullClass(typeId){
            if(!RegionMap._hullByTypeId){
                RegionMap._hullByTypeId = new Map();
                let hullByGroupId = new Map();
                for(let [hull, groupIds] of Object.entries(RegionMap.hullGroups)){
                    groupIds.forEach(groupId => hullByGroupId.set(groupId, hull));
                }
                for(let groupData of (Util.getObjVal(Init, `universeCategories.${RegionMap.shipCategoryId}.groups`) || [])){
                    let hull = hullByGroupId.get(groupData.id);
                    if(hull){
                        (groupData.types || []).forEach(type => RegionMap._hullByTypeId.set(type.id, hull));
                    }
                }
            }
            return RegionMap._hullByTypeId.get(parseInt(typeId)) || 'unknown';
        }

        /**
         * bracket of a hull class or station kind, like the in-game overview (light pixels, dark outline)
         * -> 16x16 pixels like the client brackets (see RegionMap.shapes). Pilot list of the Scanning module
         * @param shape     hull class (getHullClass()) or station kind (getStationKind())
         * @returns {string}
         */
        static getShipSvg(shape){
            let d = RegionMap.shapes[shape] || RegionMap.shapes.unknown;
            return `<path class="pf-region-map-shape-halo" d="${d}"/><path class="pf-region-map-shape" d="${d}"/>`;
        }

        /**
         * pilot of the map user data (pilot list of the Scanning module)
         * @param user      character data with log (map user data)
         * @param systemId  CCP systemId
         * @returns {{id, name, ship, hull, docked, stationKind, station, systemId, systemName}}
         */
        static newPilot(user, systemId){
            return {
                id: parseInt(user.id) || 0,
                name: user.name || '',
                ship: Util.getObjVal(user, 'log.ship.typeName') || '',
                hull: RegionMap.getHullClass(Util.getObjVal(user, 'log.ship.typeId')),
                docked: !!(Util.getObjVal(user, 'log.station.id') || Util.getObjVal(user, 'log.structure.id')),
                stationKind: RegionMap.getStationKind(Util.getObjVal(user, 'log.structure.type.id'), !!Util.getObjVal(user, 'log.structure.id')),
                station: Util.getObjVal(user, 'log.structure.name') || Util.getObjVal(user, 'log.station.name') || '',
                systemId: systemId,
                systemName: Util.getObjVal(user, 'log.system.name') || ''
            };
        }

        /**
         * ship of a pilot, and where the pilot is docked (pilot list)
         * @param pilot see newPilot()
         * @returns {string}
         */
        static getPilotShipText(pilot){
            return pilot.docked ? [pilot.ship, 'docked', pilot.station].filter(Boolean).join(' · ') : pilot.ship;
        }

        /**
         * small inline icon of a pilot for lists: the ship outline, or the station outline if docked
         * @param pilot {hull, docked, stationKind}, see getMapData()
         * @returns {string}
         */
        static getShapeIconSvg(pilot){
            let shape = pilot.docked ? pilot.stationKind : pilot.hull;
            return `<svg class="pf-region-map-shape-icon" width="16" height="16" viewBox="0 0 16 16">${RegionMap.getShipSvg(shape)}</svg>`;
        }

        /**
         * station kind of a docked pilot: NPC station, or the Upwell structure by its type (size and kind)
         * @param structureTypeId
         * @param inStructure   docked in a structure (its type may be unknown)
         * @returns {string}    station, citadelM|L|XL, engineeringM|L|XL, refineryM|L
         */
        static getStationKind(structureTypeId, inStructure = false){
            structureTypeId = parseInt(structureTypeId) || 0;
            if(!structureTypeId){
                return inStructure ? 'citadelM' : 'station';
            }
            return Object.keys(RegionMap.structureTypes).find(kind => RegionMap.structureTypes[kind].includes(structureTypeId)) ||
                'citadelM';
        }

        /**
         * pilots count badge (map and legend): pill with an icon and the count
         * -> in space: person, top right of the dot. Docked: station, top left (see getCountBadgeRect())
         * -> a pill, so it is not mistaken for the Jove Observatory frame (round frame around the dot)
         * @param count
         * @param x         left end of the pill, docked: right end
         * @param y
         * @param scale
         * @param docked
         * @returns {string}
         */
        static getCountBadgeSvg(count, x, y, scale = 1, docked = false){
            let groupEl = svgEl('g', {
                class: `pf-region-map-badge${docked ? ' pf-region-map-badge-docked' : ''}`,
                transform: `translate(${x},${y}) scale(${scale})`
            });
            let icon = docked ?
                // house: roof, walls and a door
                '<path class="pf-region-map-badge-icon" fill-rule="evenodd" d="M2,-0.4 L5.8,-4 L9.6,-0.4 H8.6 V3.8 H3 V-0.4 Z M4.9,3.8 V1.2 H6.7 V3.8 Z"/>' :
                '<circle class="pf-region-map-badge-icon" cx="5.8" cy="-2.1" r="1.9"/>' +
                '<path class="pf-region-map-badge-icon" d="M2.5,3.9 Q2.5,0.4 5.8,0.4 Q9.1,0.4 9.1,3.9 Z"/>';
            // locator: green rings going out from the badge of your location (behind the badge)
            groupEl.innerHTML = '<circle class="pf-region-map-locator" r="8"/>' +
                `<rect class="pf-region-map-badge-bg" y="-${RegionMap.badgeHeight / 2}" height="${RegionMap.badgeHeight}" rx="${RegionMap.badgeHeight / 2}"/>` +
                icon + '<text text-anchor="middle" dominant-baseline="central"/>';
            RegionMap.setCountBadge(groupEl, count);
            return groupEl.outerHTML;
        }

        /**
         * area of a pilots badge relative to its system, in dot units
         * @param badgeEl
         * @returns {{x1, y1, x2, y2}}
         */
        static getCountBadgeRect(badgeEl){
            let width = RegionMap.getCountBadgeWidth(badgeEl.dataset.count);
            let {x, y} = RegionMap.badgePosition;
            let x1 = badgeEl.classList.contains('pf-region-map-badge-docked') ? -x - width : x;
            return {x1, y1: y - RegionMap.badgeHeight / 2, x2: x1 + width, y2: y + RegionMap.badgeHeight / 2};
        }

        /**
         * set the count of a pilots badge, the pill width follows the digits
         * -> updates in place, so the location animations of the badge keep running
         * @param badgeEl
         * @param count
         */
        static setCountBadge(badgeEl, count){
            count = String(parseInt(count) || 0);
            if(badgeEl.dataset.count === count){
                return;
            }
            badgeEl.dataset.count = count;
            let width = RegionMap.getCountBadgeWidth(count);
            // the docked pill grows to the left, away from the dot
            let left = badgeEl.classList.contains('pf-region-map-badge-docked') ? -width : 0;
            let bgEl = badgeEl.querySelector('.pf-region-map-badge-bg');
            bgEl.setAttribute('x', left);
            bgEl.setAttribute('width', width);
            badgeEl.querySelectorAll('.pf-region-map-badge-icon').forEach(el => el.setAttribute('transform', `translate(${left},0)`));
            // locator: same size whatever the count, centered on the pill
            badgeEl.querySelector('.pf-region-map-locator').setAttribute('cx', left + width / 2);
            // count centered right of the icon
            let textEl = badgeEl.querySelector('text');
            textEl.setAttribute('x', left + width / 2 + 4);
            textEl.textContent = count;
        }

        /**
         * width of a pilots badge (pill), in badge units
         * @param count
         * @returns {number}
         */
        static getCountBadgeWidth(count){
            return 14 + 5.6 * String(count).length;
        }

        /**
         * data of this map
         * -> systems by CCP systemId, wormhole connections, characters by CCP systemId, active system
         * @returns {{systems: Map, connections: Array, pilots: Map, activeSystemId: number}}
         */
        getMapData(){
            let systems = new Map();        // CCP systemId => system data
            let connections = [];
            let pilots = new Map();         // CCP systemId => [{name, ship}]

            let mapData = Util.getCurrentMapData(this._mapId) || {};
            let systemsById = new Map();
            for(let systemData of (Util.getObjVal(mapData, 'data.systems') || [])){
                if(this._pendingSigTypes.size && systemData.wormholes){
                    systemData = Object.assign({}, systemData, {
                        wormholes: systemData.wormholes.map(sig => this.applyPendingSigTypes(sig))
                    });
                }
                systemsById.set(systemData.id, systemData);
                if(systemData.systemId){
                    systems.set(systemData.systemId, systemData);
                }
            }

            let connectionsById = new Map();
            for(let connectionData of (Util.getObjVal(mapData, 'data.connections') || [])){
                let pending = RegionMap.getPending(this._pendingTypes, connectionData.id);
                if(pending){
                    let other = (connectionData.type || []).filter(type => !RegionMap.isCardType(type));
                    let stamps = RegionMap.getStageStamps(connectionData.type || [], pending.types, pending.time);
                    connectionData = Object.assign({}, connectionData, stamps, {type: [...other, ...pending.types], scope: pending.scope});
                }
                connectionsById.set(connectionData.id, connectionData);
                if(connectionData.scope === 'stargate'){
                    continue;
                }
                let source = systemsById.get(connectionData.source);
                let target = systemsById.get(connectionData.target);
                if(source && target){
                    connections.push({
                        id: connectionData.id,
                        created: connectionData.created,
                        scope: connectionData.scope,
                        types: connectionData.type || [],
                        source: source,
                        target: target
                    });
                }
            }

            let mapUserData = Util.getCurrentMapUserData(this._mapId) || {};
            for(let systemUserData of (Util.getObjVal(mapUserData, 'data.systems') || [])){
                pilots.set(systemUserData.id, (systemUserData.user || []).map(user => RegionMap.newPilot(user, systemUserData.id))
                    .sort((x, y) => x.name.localeCompare(y.name)));
            }

            let activeSystemId = this.getActiveSystemId();
            let mapEl = this.getMapElement();

            // systems drawn on the map but not yet in the map data (added since the last map update)
            let drawnSystemIds = new Set(mapEl ?
                [...mapEl.querySelectorAll(`.${MapUtil.config.systemClass}`)].map(el => $(el).data('systemId')) : []);

            return {systems, systemsById, connections, connectionsById, pilots, activeSystemId, drawnSystemIds};
        }

        /**
         * wormhole signatures of a system, with destination and state
         * -> state by age (signature created) and the wormhole type's max lifetime, or by a linked connection
         *    (EOL, mass critical) if there is one
         * @param systemData        map system data
         * @param mapData           getMapData(): connections and systems by id (linked connection)
         * @returns {Array<{name: string, connectionId: number|null, to: string, type: string, label: string, size: string,
         *     mass: string, used: number|null, timeEol: boolean, state: string, text: string}>}
         */
        static getWormholes(systemData, mapData = {}){
            let connectionsById = mapData.connectionsById || new Map();
            let systemsById = mapData.systemsById || new Map();
            let now = Date.now() / 1000;
            return ((systemData || {}).wormholes || []).map(sig => {
                let whType = sig.typeId ? Object.values(Init.wormholes || {}).find(wh => wh.typeId === sig.typeId) : null;
                let to = '?';
                let type = '';
                let lifetime = 0;           // hours, 0: unknown
                // destination class ("C14", "C5", "H") and effect ("wolfRayet"): interesting wormholes, see getInterest()
                let destClass = '';
                let destEffect = '';
                let destStatics = [];       // classes of the destination's statics ("C2", "H"), only for unnamed J-systems (J123456)
                if(whType){
                    type = whType.name;
                    to = whType.security || '?';
                    destClass = whType.security || '';
                    lifetime = parseFloat(whType.maxStableTime) || 0;
                }else if(sig.typeId){
                    let incoming = [...(Init.incomingWormholesSpecific || []), ...(Init.incomingWormholesGeneric || [])]
                        .find(option => option.value === sig.typeId);
                    if(incoming){
                        type = 'K162';
                        to = incoming.text.replace(/^K162 - /, '').replace(/ \(.*\)$/, '');
                        destClass = to.split(' ')[0];        // "C14 Sentinel": the option has no class field
                    }
                }

                let age = Math.max(0, now - sig.created);
                let knownLifetime = lifetime > 0;
                let lifetimeSec = (knownLifetime ? lifetime : RegionMap.whDefaultLifetime) * 3600;
                let left = lifetimeSec - age;

                let connection = sig.connectionId ? connectionsById.get(sig.connectionId) : null;
                // no connection yet: what was set in the Scanning module is on the signature
                let connectionTypes = (connection ? connection.type : sig.connectionType) || [];
                let eol = connectionTypes.some(type => type.startsWith('wh_eol'));
                let stage = RegionMap.getLifetimeStage(connectionTypes, connection || sig, now);
                let critical = connectionTypes.includes('wh_critical');
                let reduced = connectionTypes.includes('wh_reduced');

                // linked connection -> real destination system
                let typeTo = to;
                let label = '';
                let destSystemId = 0;       // CCP systemId of the linked destination: click its name to select it
                if(connection && systemData){
                    let otherId = connection.source === systemData.id ? connection.target : connection.source;
                    let other = systemsById.get(otherId);
                    if(other){
                        destClass = other.security || destClass;
                        destEffect = other.effect || '';
                        destStatics = /^J\d/.test(other.name || '') ?
                            (other.statics || []).map(name => Util.getObjVal(Init.wormholes, `${name}.security`)).filter(Boolean) : [];
                        to = (other.alias && other.alias !== other.name ? other.alias : other.name) || to;
                        if(other.security && other.security !== to){
                            typeTo = other.security;
                        }
                        label = RegionMap.getSystemLabel(other);
                        destSystemId = other.systemId || 0;
                    }
                }
                if(!label){
                    // destination not known yet: class and wormhole type, else the signature
                    label = to !== '?' ? [to, type].filter(Boolean).join(' ') : `${(sig.name || '').toUpperCase()} ?`;
                }
                // lifetime stage seen in game (<1d, <4h, <1h): at most that long from when it was set (>1d: below)
                // -> unknown lifetime (assumed): the stage replaces the guess
                // -> set after the type's lifetime ran out: the wormhole was seen alive, so the type's lifetime is
                //    wrong (wrong type, or it spawned later than the signature) and the stage replaces it as well
                let seenAfterLifetime = false;
                let fullSec = lifetimeSec;      // full time fill
                if(stage.left !== null){
                    seenAfterLifetime = knownLifetime && stage.since - sig.created >= lifetimeSec;
                    left = knownLifetime && !seenAfterLifetime ? Math.min(left, stage.left) : stage.left;
                    fullSec = RegionMap.getFullTime(lifetimeSec, stage, knownLifetime && !seenAfterLifetime);
                }
                // ">1d" seen in game: at least that long, whatever the type or the guess says
                let atLeast = stage.floor > 0 && stage.floor > left;      // null > 0: false
                if(atLeast){
                    left = stage.floor;
                    fullSec = Math.max(fullSec, stage.cap);
                }

                let state = 'normal';
                if(left <= 0 && !eol && !critical){
                    state = 'gone';
                }else if(left < RegionMap.whClosingTime || RegionMap.isMarkedClosing(connectionTypes)){
                    state = 'closing';          // whatever the mass
                }else if(critical){
                    state = 'critical';
                }else if(reduced){
                    state = 'reduced';
                }

                let sizeType = connectionTypes.find(type => type.startsWith('wh_jump_mass_'));
                let size = sizeType && Init.wormholeSizes[sizeType] ? Init.wormholeSizes[sizeType].label :
                    (whType && whType.size ? whType.size.label : '');

                return {name: sig.name, signatureId: sig.id,
                    connectionId: connection ? connection.id : null, scope: connection ? connection.scope : 'wh',
                    preserveMass: connectionTypes.includes('preserve_mass'), to, destSystemId, eolMarked: eol, destClass, destEffect, destStatics,
                    type: [type, typeTo !== to ? typeTo : ''].filter(Boolean).join(' '), label, size,
                    mass: critical ? 'critical' : (reduced ? 'reduced' : 'stable'),
                    used: RegionMap.getTimeUsed(left, fullSec), timeEol: eol || (left > 0 && left < RegionMap.whEolTime),
                    critical, reduced, born: Math.floor(sig.created) || 0, closes: left > 0 ? Math.floor(now + left) : 0,
                    massKnown: !!connection || MapUtil.allConnectionMassStatusTypes().some(type => connectionTypes.includes(type)),
                    estimated: !knownLifetime && stage.left === null && !atLeast, atLeast, stageType: stage.type,
                    markedLate: seenAfterLifetime ? lifetime : 0, state,
                    expired: state === 'gone' && left < -RegionMap.whGoneTime};     // closed for long: no system icon
            });
        }

        /**
         * connection type set in the Scanning module: size, lifetime stage, mass (wh_*), preserve mass
         * @param type
         * @returns {boolean}
         */
        static isCardType(type){
            return type.startsWith('wh_') || type === 'preserve_mass';
        }

        /**
         * short label of a map system: "C5 J115522", "Amamake" (no H/L/0.0 prefix)
         * @param systemData    map system data
         * @returns {string}
         */
        static getSystemLabel(systemData){
            let label = systemData.alias && systemData.alias !== systemData.name ? systemData.alias : systemData.name;
            if(systemData.security && systemData.security !== label && !/^(H|L|0\.0)$/.test(systemData.security)){
                label = `${systemData.security} ${label}`;
            }
            return label;
        }

        /**
         * split a destination label around the system's level, so it can be shown in its color
         * -> k-space labels come without H/L/0.0 (see getSystemLabel()), the level is shown anyway
         * @param label     "C5 J115522", "Amamake", "JB Amamake"
         * @param security  "C5", "H", "L", "0.0", '' if unknown
         * @returns {{prefix: string, security: string, name: string}}
         */
        static getLabelParts(label, security){
            let [, prefix, name] = label.match(/^(JB |Abyssal )?(.*)$/);
            if(security && (name === security || name.startsWith(`${security} `))){
                name = name.slice(security.length + 1);
            }
            return {prefix: prefix || '', security: security || '', name};
        }

        /**
         * scan age level (dot colors on the map, Scanning module)
         * @param scanAge   s since the last scan, Infinity: never
         * @returns {string}    fresh, aging, old, never (see RegionMap.scanLevels)
         */
        static getScanLevel(scanAge){
            return scanAge < RegionMap.scanFreshAge ? 'fresh' : (scanAge < RegionMap.scanRecentAge ? 'aging' :
                (scanAge < RegionMap.scanStaleAge ? 'old' : 'never'));
        }

        /**
         * "1 jump", "3 jumps"
         * @param count
         * @param word
         * @param pluralWord    if not word + "s"
         * @returns {string}
         */
        static plural(count, word, pluralWord = word + 's'){
            return `${count} ${count === 1 ? word : pluralWord}`;
        }

        /**
         * color level of the time fill (wormhole tags, Scanning rows) by the time left
         * -> eol: under 4h (marked or by its lifetime), late: 2/3 used, mid: 1/3 used, fresh: less
         * @param row       getWormholes() row
         * @returns {string}    '' if the age is unknown (no fill) or it is probably closed
         */
        static getTimeLevel(row){
            if(row.state === 'gone' || (row.used === null && !row.timeEol)){
                return '';
            }
            if(row.timeEol){
                return 'eol';
            }
            return row.used >= 2 / 3 ? 'late' : (row.used >= 1 / 3 ? 'mid' : 'fresh');
        }

        /**
         * share of the lifetime used: the full bar is always the whole lifetime of the wormhole type
         * -> a stage (<1d, <4h) only changes the time left: "<4h" on a 16h wormhole leaves at most a quarter
         * @param left          s left
         * @param lifetimeSec   s lifetime (type or assumed), see getFullTime()
         * @returns {number}    0..1
         */
        static getTimeUsed(left, lifetimeSec){
            return Math.min(1, Math.max(0, 1 - left / lifetimeSec));
        }

        /**
         * time of a full time fill: the lifetime of the wormhole type
         * -> a stage that replaces the lifetime (unknown, or set after it ran out) can give more time than it
         *    ("<1d" on a K162, 16h assumed): then the stage's cap, so the fill still empties
         * @param lifetimeSec       s lifetime (type or assumed)
         * @param stage             getLifetimeStage()
         * @param typeKnown         the type's lifetime applies (the stage only caps it)
         * @returns {number}        s
         */
        static getFullTime(lifetimeSec, stage, typeKnown){
            return typeKnown ? lifetimeSec : Math.max(lifetimeSec, stage.cap);
        }

        /**
         * lifetime stage of a wormhole connection, as seen in game (show info) and set on the connection
         * -> each stage caps the time left, counted from when it was set: <1d 24h, <4h 4h, <1h 1h, zombie 0
         * -> EOL phase and "<1d" can both be set (standard map menu): the smaller cap wins
         * -> ">1d" (floor stage) is no cap but a minimum: floor, s left at least
         * @param types         connection types
         * @param connection    map data connection (eolUpdated, decayUpdated: unix s)
         * @param now           unix s
         * @returns {{type: string, left: number|null, since: number, cap: number, floor: number|null}}   type: most
         *     advanced stage set, left: s left by the stages, since: unix s of the last stage set (0: none), cap: s cap of
         *     the stage that gives the time left (floor stage: its time), floor: s left at least (null: no floor stage)
         */
        static getLifetimeStage(types, connection, now){
            let type = '';
            let left = null;
            let since = 0;
            let cap = 0;
            let floor = null;
            for(let [stageType, stage] of Object.entries(RegionMap.whStages)){
                if(!types.includes(stageType)){
                    continue;
                }
                type = stageType;       // whStages: least to most advanced
                let stageSince = connection[stage.updated];
                if(stageSince && stage.floor){
                    floor = stage.time - (now - stageSince);
                    cap = Math.max(cap, stage.time);
                }else if(stageSince){
                    let stageLeft = stage.time - (now - stageSince);
                    if(left === null || stageLeft < left){
                        left = stageLeft;
                        cap = stage.time;
                    }
                    since = Math.max(since, stageSince);
                }
            }
            return {type, left, since, cap, floor};
        }

        /**
         * wormhole space facts of a system, as marked on the standard map, in its colors: statics, shattered, effect
         * @param systemData    map system data
         * @returns {Array<{kind: string, cls: string, name: string}>}
         */
        static getSystemInfoMarks(systemData){
            let marks = [];
            for(let wormholeName of (systemData.statics || [])){
                let security = Util.getObjVal(Init.wormholes, `${wormholeName}.security`);
                if(security){
                    marks.push({kind: 'static', cls: Util.getSecurityClassForSystem(security), name: security});
                }
            }
            if(systemData.shattered){
                marks.push({kind: 'shattered', cls: Util.getSecurityClassForSystem('SH'), name: 'shattered'});
            }
            let effectClass = systemData.effect ? MapUtil.getEffectInfoForSystem(systemData.effect, 'class') : '';
            if(effectClass){
                // black hole: black on the standard map, unreadable on the dark tag
                marks.push({kind: 'effect', cls: systemData.effect === 'blackHole' ? 'pf-region-map-sysmark-blackhole' : effectClass,
                    name: MapUtil.getEffectInfoForSystem(systemData.effect, 'name')});
            }
            return marks;
        }

        /**
         * row for a wormhole connection without a linked signature on this side
         * @param connection    getMapData() connection
         * @param systemId      CCP systemId of this side
         * @param mapData       getMapData()
         * @returns {Object}    same as getWormholes() rows
         */
        static getConnectionWormhole(connection, systemId, mapData){
            let other = connection.source.systemId === systemId ? connection.target : connection.source;
            let types = connection.types;
            let now = Date.now() / 1000;
            let eol = types.some(type => type.startsWith('wh_eol'));
            let critical = types.includes('wh_critical');
            let reduced = types.includes('wh_reduced');
            let age = connection.created ? Math.max(0, now - connection.created) : 0;
            let lifetimeSec = RegionMap.whDefaultLifetime * 3600;
            let left = lifetimeSec - age;
            let stage = RegionMap.getLifetimeStage(types, mapData.connectionsById.get(connection.id) || {}, now);
            if(stage.left !== null){
                left = stage.left;      // lifetime unknown here (assumed): the stage replaces the guess
            }
            let fullSec = stage.left !== null ? RegionMap.getFullTime(lifetimeSec, stage, false) : lifetimeSec;
            // ">1d" seen in game: at least that long
            let atLeast = stage.floor > 0 && stage.floor > left;      // null > 0: false
            if(atLeast){
                left = stage.floor;
                fullSec = Math.max(fullSec, stage.cap);
            }
            let timeKnown = age > 0 || stage.left !== null || atLeast;
            let sizeType = types.find(type => type.startsWith('wh_jump_mass_'));
            let state = connection.scope === 'wh' ? RegionMap.getConnectionState(connection) : 'normal';
            return {name: '', connectionId: connection.id, scope: connection.scope, preserveMass: types.includes('preserve_mass'),
                to: other.name, destSystemId: other.systemId || 0, type: '', eolMarked: eol,
                destClass: other.security || '', destEffect: other.effect || '',
                label: ({jumpbridge: 'JB ', abyssal: 'Abyssal '}[connection.scope] || '') + RegionMap.getSystemLabel(other),
                size: sizeType && Init.wormholeSizes[sizeType] ? Init.wormholeSizes[sizeType].label : '',
                mass: critical ? 'critical' : (reduced ? 'reduced' : 'stable'),
                used: timeKnown ? RegionMap.getTimeUsed(left, fullSec) : null,
                timeEol: eol || (timeKnown && left < RegionMap.whEolTime),
                critical, reduced, massKnown: connection.scope === 'wh' ? true : null, born: age ? Math.floor(connection.created) : 0,
                closes: timeKnown && left > 0 ? Math.floor(now + left) : 0,
                estimated: stage.left === null && !atLeast, atLeast, stageType: stage.type,
                unlinked: true, state};
        }

        /**
         * width of a text in px, measured with the region map's font (canvas, works before the text is in the DOM)
         * -> +1px: canvas and svg text rendering differ a little
         * @param text
         * @param size  font size px
         * @returns {number}
         */
        static getTextWidth(text, size){
            let ctx = RegionMap._measureCtx || (RegionMap._measureCtx = document.createElement('canvas').getContext('2d'));
            // font of the svg texts ("Oxygen Bold"), not of the svg itself
            if(!RegionMap._measureFamily){
                let textEl = document.querySelector('.pf-region-map-svg text');
                RegionMap._measureFamily = textEl ? getComputedStyle(textEl).fontFamily : '';      // kept once found
            }
            ctx.font = `${size}px ${RegionMap._measureFamily || '"Oxygen Bold", sans-serif'}`;
            return Math.ceil(ctx.measureText(text).width) + 1;
        }

        /**
         * EVE time (UTC) clock of a unix timestamp: "18:40"
         * @param unix  s
         * @returns {string}
         */
        static formatEveTime(unix){
            return new Date(unix * 1000).toISOString().slice(11, 16);
        }

        /**
         * time left of a wormhole: "7h", "~7h" (estimated), "≥23h" (at least, ">1d" seen), "closed?" if it is probably
         * closed, '' if unknown
         * @param row   getWormholes() row
         * @returns {string}
         */
        static formatTimeLeft(row){
            return row.closes ? `${RegionMap.getTimePrefix(row)}${RegionMap.formatAge(Math.max(0, row.closes - Date.now() / 1000))}` :
                (row.state === 'gone' ? RegionMap.whClosedTag : '');
        }

        /**
         * prefix of a time left or closing time: "~" estimated (lifetime assumed), "≥" at least (">1d" seen)
         * @param row   getWormholes() row
         * @returns {string}
         */
        static getTimePrefix(row){
            return row.atLeast ? '≥' : (row.estimated ? '~' : '');
        }

        /**
         * path of a circle around 0,0
         * @param r
         * @returns {string}
         */
        static getCirclePath(r){
            return `M${-r},0 a${r},${r} 0 1,0 ${r * 2},0 a${r},${r} 0 1,0 ${-r * 2},0 Z`;
        }

        /**
         * "x,y" of a point on a circle around 0,0
         * @param r
         * @param angle     radians
         * @returns {string}
         */
        static getPolarPoint(r, angle){
            return `${(r * Math.cos(angle)).toFixed(2)},${(r * Math.sin(angle)).toFixed(2)}`;
        }

        /**
         * svg of the Jove Observatory frame: a round portrait frame (medallion) around the dot
         * -> ring, a vortex texture between the dot and the ring (the wormholes it brings: Drifter wormholes spawn in
         *    systems with an observatory) and the observatory "eye" as the crest on top (not on the selected system)
         * -> not a badge, so it is not mistaken for the pilots count (pill, top right)
         * -> every stroked shape is a path (non-scaling-stroke: fixed screen width like the other map lines)
         * -> built once, map size (the legend scales it down)
         * @returns {string}
         */
        static getJoveSvg(){
            if(RegionMap._joveSvg){
                return RegionMap._joveSvg;
            }
            let r = RegionMap.joveRadius, {w: eyeW, h: eyeH} = RegionMap.joveEye;
            let eye = `M${-eyeW},${-r} Q0,${-r - eyeH} ${eyeW},${-r} Q0,${-r + eyeH} ${-eyeW},${-r} Z`;
            // vortex: arms from the ring spiralling in to the dot edge, all turning the same way
            let arms = 8;                           // few long arms: a swirl, not hatching
            let gap = 0.5;                          // free space at the ring and at the dot edge
            let twist = 1.3;                        // radians each arm turns from the ring to the dot
            let outer = r - gap, inner = RegionMap.dotRadius + gap;
            let vortex = Array.from({length: arms}, (_, i) => {
                let angle = i * 2 * Math.PI / arms;
                // along the ring first, then curving in
                return `M${RegionMap.getPolarPoint(outer, angle)} C${RegionMap.getPolarPoint(outer - 0.3, angle + twist * 0.4)} ` +
                    `${RegionMap.getPolarPoint(inner + 0.6, angle + twist * 0.75)} ${RegionMap.getPolarPoint(inner, angle + twist)}`;
            }).join(' ');
            // dark outline under the ring: readable on top of links
            RegionMap._joveSvg = `<path class="pf-region-map-jove-outline" d="${RegionMap.getCirclePath(r)}"/>` +
                `<path class="pf-region-map-jove-vortex" d="${vortex}"/>` +
                `<path class="pf-region-map-jove-ring" d="${RegionMap.getCirclePath(r)}"/>` +
                '<g class="pf-region-map-jove-crest">' +
                `<path class="pf-region-map-jove-eye" d="${eye}"/><circle class="pf-region-map-jove-pupil" cy="${-r}" r="1.2"/>` +
                '</g>';
            return RegionMap._joveSvg;
        }

        /**
         * eye (crest) of the Jove frame as a box (drawing units, around the dot center): label obstacle
         * @returns {{x1: number, y1: number, x2: number, y2: number}}
         */
        static getJoveEyeRect(){
            let r = RegionMap.joveRadius, {w, h} = RegionMap.joveEye;
            return {x1: -w, y1: -r - h / 2, x2: w, y2: -r + h / 2};
        }

        /**
         * svg of the icon inside a system dot (wormhole spiral on a dark disc)
         * @returns {string}
         */
        static getIconsSvg(){
            return '<g class="pf-region-map-whmark" transform="scale(1.4)"><circle class="pf-region-map-icon-bg" r="5.5"/>' +
                    `<path class="pf-region-map-whmark-glyph" transform="translate(0.8,-0.4)" d="${RegionMap.whGlyphPath}"/></g>`;
        }

        /**
         * segments a-b and c-d cross (points {x, y}), touching ends excluded
         * @returns {boolean}
         */
        static segmentsCross(a, b, c, d){
            let cross = (o, p, q) => (p.x - o.x) * (q.y - o.y) - (p.y - o.y) * (q.x - o.x);
            let d1 = cross(c, d, a), d2 = cross(c, d, b), d3 = cross(a, b, c), d4 = cross(a, b, d);
            return d1 * d2 < 0 && d3 * d4 < 0;
        }

        /**
         * segment a-b crosses or lies in rect {x1, y1, x2, y2}
         * @returns {boolean}
         */
        static segmentHitsRect(a, b, rect){
            let inside = p => p.x > rect.x1 && p.x < rect.x2 && p.y > rect.y1 && p.y < rect.y2;
            if(inside(a) || inside(b)){
                return true;
            }
            let c = [{x: rect.x1, y: rect.y1}, {x: rect.x2, y: rect.y1}, {x: rect.x2, y: rect.y2}, {x: rect.x1, y: rect.y2}];
            return c.some((p, i) => RegionMap.segmentsCross(a, b, p, c[(i + 1) % 4]));
        }

        /**
         * distance of point p from segment a-b
         * @returns {number}
         */
        static pointSegmentDistance(p, a, b){
            let dx = b.x - a.x, dy = b.y - a.y;
            let t = dx || dy ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy))) : 0;
            return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
        }

        /**
         * points of a wormhole curve between two region systems (quadratic, bent sideways), svg units
         * @param a         node
         * @param b         node
         * @param bend      share of the distance, sign: side
         * @param steps
         * @returns {{c: {x, y}, points: Array<{x, y}>}}   c: control point
         */
        static getCurve(a, b, bend, steps = 12){
            let c = {x: (a.x + b.x) / 2 - (b.y - a.y) * bend, y: (a.y + b.y) / 2 + (b.x - a.x) * bend};
            let points = [];
            for(let i = 0; i <= steps; i++){
                let t = i / steps, u = 1 - t;
                points.push({x: u * u * a.x + 2 * u * t * c.x + t * t * b.x, y: u * u * a.y + 2 * u * t * c.y + t * t * b.y});
            }
            return {c, points};
        }

        /**
         * bend of a wormhole curve between two region systems: around other systems, few crossings with the
         * wormhole lines placed so far
         * @param a         node
         * @param b         node
         * @param placed    {segments}: wormhole line pieces placed so far (the chosen curve is added)
         * @returns {number}
         */
        getCurveBend(a, b, placed){
            let dotClear = (RegionMap.dotRadius + 4) * (this._nodeScale || 1);
            let x1 = Math.min(a.x, b.x), x2 = Math.max(a.x, b.x), y1 = Math.min(a.y, b.y), y2 = Math.max(a.y, b.y);
            let pad = Math.hypot(b.x - a.x, b.y - a.y) * 0.5 + dotClear;
            let near = [...this._layout.nodes.values()].filter(node => node !== a && node !== b &&
                node.x > x1 - pad && node.x < x2 + pad && node.y > y1 - pad && node.y < y2 + pad);
            let best = null;
            for(let bend of RegionMap.curveBends){
                let {points} = RegionMap.getCurve(a, b, bend);
                let pieces = points.slice(1).map((p, i) => [points[i], p]);
                let cost = Math.abs(bend - RegionMap.curveBends[0]) * 0.5;      // prefer the usual bend
                for(let node of near){
                    if(pieces.some(([p, q]) => RegionMap.pointSegmentDistance(node, p, q) < dotClear)){
                        cost += 1;
                    }
                }
                for(let [p, q] of pieces){
                    cost += 0.3 * placed.segments.filter(([r, t]) => RegionMap.segmentsCross(p, q, r, t)).length;
                }
                if(!best || cost < best.cost){
                    best = {bend, cost, pieces};
                }
            }
            placed.segments.push(...best.pieces);
            return best.bend;
        }

        /**
         * possible positions of a wormhole stub (leaving the region) with its label tag: RegionMap.stubAngleSteps
         * directions x RegionMap.stubLengths, each with the cost of everything that does not move
         * -> costs: tag or stub on a system dot (worst), tag on a system name, a wormhole line or a gate line;
         *    close to the system's gate lines; longer stubs
         * @param node
         * @param size          tag box {w, h} (base px)
         * @param obstacles     {dots, names, lines, gates} (svg units)
         * @returns {Array<{angle: number, length: number, cost: number, rect: {}, segment: Array}>}
         */
        getStubCandidates(node, size, obstacles){
            let scale = this._nodeScale || 1;
            let labelW = size.w * scale, labelH = size.h * scale;
            let reach = (RegionMap.dotRadius + Math.max(...RegionMap.stubLengths) + RegionMap.stubTagGap) * scale + labelW;
            let inReach = (p, q) => Math.max(p.x, q.x) > node.x - reach && Math.min(p.x, q.x) < node.x + reach &&
                Math.max(p.y, q.y) > node.y - reach && Math.min(p.y, q.y) < node.y + reach;
            let rectInReach = rect => inReach({x: rect.x1, y: rect.y1}, {x: rect.x2, y: rect.y2});
            let dots = obstacles.dots.filter(rectInReach);
            let names = obstacles.names.filter(rectInReach);
            let lines = obstacles.lines.filter(([p, q]) => inReach(p, q));
            // gate lines not from this system (its own leave in node.angles)
            let gates = obstacles.gates.filter(({a, b}) => a !== node && b !== node && inReach(a, b)).map(({a, b}) => [a, b]);
            let taken = node.angles || [];
            let dotHalf = (RegionMap.dotRadius + 3) * scale;

            let candidates = [];
            for(let step = 0; step < RegionMap.stubAngleSteps; step++){
                let angle = -Math.PI / 2 + step * 2 * Math.PI / RegionMap.stubAngleSteps;
                let cos = Math.cos(angle), sin = Math.sin(angle);
                // away from the system's gate lines (radians, 0: on one)
                let spread = taken.length ? Math.min(...taken.map(t => RegionMap.angleDiff(angle, t))) : Math.PI;
                RegionMap.stubLengths.forEach((extra, lengthIndex) => {
                    let length = RegionMap.dotRadius + extra;
                    let end = {x: node.x + cos * length * scale, y: node.y + sin * length * scale};
                    let start = {x: node.x + cos * dotHalf, y: node.y + sin * dotHalf};
                    // label box, same anchoring as the drawn label
                    let lx = node.x + cos * (length + RegionMap.stubTagGap) * scale;
                    let ly = node.y + sin * (length + RegionMap.stubTagGap) * scale + (sin > 0.5 ? 4 : (sin < -0.5 ? -2 : 0)) * scale;
                    let x1 = cos > 0.35 ? lx : (cos < -0.35 ? lx - labelW : lx - labelW / 2);
                    let rect = {x1, y1: ly - labelH / 2, x2: x1 + labelW, y2: ly + labelH / 2};

                    let cost = (Math.PI - spread) * 0.3 + lengthIndex * 0.2 + (1 + sin) * 0.02;   // small preference for up
                    for(let dot of dots){
                        // tag over a system (its own one too): any share of it is worse than every other cost
                        let covered = RegionMap.rectOverlap(rect, dot);
                        if(covered > 0){
                            cost += 12 + 20 * covered / (labelW * labelH);
                        }
                        // stub over another system
                        if(dot.node && dot.node !== node && RegionMap.pointSegmentDistance(dot.node, start, end) < dotHalf){
                            cost += 3;
                        }
                    }
                    // system names can move to another side of their dot (placeLabels()), but not always
                    for(let name of names){
                        cost += 3 * RegionMap.rectOverlap(rect, name) / (labelW * labelH);
                        cost += RegionMap.segmentHitsRect(start, end, name) ? 0.3 : 0;
                    }
                    for(let [p, q] of lines){
                        cost += RegionMap.segmentHitsRect(p, q, rect) ? 1 : 0;
                        cost += RegionMap.segmentsCross(start, end, p, q) ? 0.8 : 0;
                    }
                    for(let [p, q] of gates){
                        cost += RegionMap.segmentHitsRect(p, q, rect) ? 0.5 : 0;
                        cost += RegionMap.segmentsCross(start, end, p, q) ? 0.3 : 0;
                    }
                    candidates.push({angle, length, cost, rect, segment: [start, end]});
                });
            }
            return candidates;
        }

        /**
         * cost between two placed stubs: tags on or near each other, stub lines through the other tag or crossing,
         * stubs of one or neighbouring systems pointing the same way
         * @param a     {node, position: candidate of getStubCandidates()}
         * @param b
         * @returns {number}
         */
        getStubPairCost(a, b){
            let scale = this._nodeScale || 1;
            let p = a.position, q = b.position;
            let cost = 0;
            let gapX = Math.max(p.rect.x1 - q.rect.x2, q.rect.x1 - p.rect.x2);
            let gapY = Math.max(p.rect.y1 - q.rect.y2, q.rect.y1 - p.rect.y2);
            let gap = Math.max(gapX, gapY) / scale;
            if(gap < 3){
                let area = (p.rect.x2 - p.rect.x1) * (p.rect.y2 - p.rect.y1);
                cost += 10 + 10 * RegionMap.rectOverlap(p.rect, q.rect) / area;
            }else if(gap < RegionMap.stubTagNear){
                cost += 1.5;
            }
            cost += RegionMap.segmentHitsRect(p.segment[0], p.segment[1], q.rect) ? 4 : 0;
            cost += RegionMap.segmentHitsRect(q.segment[0], q.segment[1], p.rect) ? 4 : 0;
            cost += RegionMap.segmentsCross(p.segment[0], p.segment[1], q.segment[0], q.segment[1]) ? 1 : 0;
            let distance = Math.hypot(a.node.x - b.node.x, a.node.y - b.node.y);
            if(distance < RegionMap.stubNeighbourReach * RegionMap.systemSpacing){
                // within ~35 degrees: up to RegionMap.stubNeighbourCost (one system: much more)
                let close = Math.max(0, 1 - RegionMap.angleDiff(p.angle, q.angle) / 0.6);
                cost += close * (a.node === b.node ? 4 : RegionMap.stubNeighbourCost);
            }
            return cost;
        }

        /**
         * place all stubs of the wormhole layer together: simulated annealing over their candidate positions
         * (point feature label placement, Christensen, Marks & Shieber 1995). A greedy one-by-one placement
         * leaves the last tags of a crowded area on top of systems.
         * -> seeded random numbers: the same map gives the same picture
         * @param segments      wormhole line pieces between region systems (svg units)
         */
        placeStubs(segments){
            let scale = this._nodeScale || 1;
            let stubEls = [...this._whLayerEl.querySelectorAll('.pf-region-map-wh-stub')];
            if(!stubEls.length){
                return;
            }

            // obstacles in svg units: dots, pilot badges, system names (default position: below the dot)
            let obstacles = {dots: [], names: [], lines: segments, gates: this._gateSegments || []};
            let dotHalf = (RegionMap.dotRadius + 3) * scale;
            let labelsOn = this._svgEl.classList.contains('pf-region-map-labels');
            for(let node of this._layout.nodes.values()){
                obstacles.dots.push({x1: node.x - dotHalf, y1: node.y - dotHalf, x2: node.x + dotHalf, y2: node.y + dotHalf, node});
                for(let badgeEl of node.el.querySelectorAll('.pf-region-map-badge')){
                    let rect = RegionMap.getCountBadgeRect(badgeEl);
                    obstacles.dots.push({x1: node.x + rect.x1 * scale, y1: node.y + rect.y1 * scale,
                        x2: node.x + rect.x2 * scale, y2: node.y + rect.y2 * scale});
                }
                let box = labelsOn && node.labelBlockEl ? node.labelBlockEl.getBBox() : null;
                if(box && box.width){
                    obstacles.names.push({x1: node.x + box.x * scale, y1: node.y + box.y * scale,
                        x2: node.x + (box.x + box.width) * scale, y2: node.y + (box.y + box.height) * scale});
                }
            }

            let stubs = stubEls.map(el => {
                this.fitStubTag(el);
                let box = el.pfTagEl.getBBox();
                // not rendered yet: estimate from the text (tag font 9px, bold and canvas differ a little)
                let lines = RegionMap.getStubLines(el);
                let size = box && box.width ? {w: box.width, h: box.height} : {
                    w: Math.max(...lines.map(line => RegionMap.getTextWidth(line, 9))) * 1.08 + 4 + 2 * RegionMap.stubTagPadX,
                    h: 9 + (lines.length - 1) * RegionMap.stubTagLine + 2 * RegionMap.stubTagPadY
                };
                let candidates = this.getStubCandidates(el.pfNode, size, obstacles);
                let position = candidates.reduce((best, candidate) => candidate.cost < best.cost ? candidate : best);
                return {el, node: el.pfNode, candidates, position};
            });

            // only stubs this close can touch each other
            let reach = 2 * (RegionMap.dotRadius + Math.max(...RegionMap.stubLengths) + 150) * scale;
            for(let stub of stubs){
                stub.near = stubs.filter(other => other !== stub &&
                    Math.hypot(other.node.x - stub.node.x, other.node.y - stub.node.y) < Math.max(reach,
                        RegionMap.stubNeighbourReach * RegionMap.systemSpacing));
            }

            let seed = 1;
            let random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
            let costAt = (stub, position) => stub.near.reduce((sum, other) =>
                sum + this.getStubPairCost({node: stub.node, position}, other), position.cost);

            let steps = Math.min(RegionMap.stubAnnealStepsMax, stubs.length * RegionMap.stubAnnealSteps);
            let temperature = 8;
            let cooling = Math.pow(0.05 / temperature, 1 / steps);
            for(let i = 0; i < steps; i++){
                let stub = stubs[Math.floor(random() * stubs.length)];
                let position = stub.candidates[Math.floor(random() * stub.candidates.length)];
                let delta = costAt(stub, position) - costAt(stub, stub.position);
                if(delta < 0 || random() < Math.exp(-delta / temperature)){
                    stub.position = position;
                }
                temperature *= cooling;
            }
            // settle: the best position of each stub with all others fixed
            for(let pass = 0; pass < 2; pass++){
                for(let stub of stubs){
                    let bestCost = costAt(stub, stub.position);
                    for(let position of stub.candidates){
                        // the own cost alone is a lower bound
                        if(position.cost < bestCost){
                            let cost = costAt(stub, position);
                            if(cost < bestCost){
                                bestCost = cost;
                                stub.position = position;
                            }
                        }
                    }
                }
            }

            for(let {el, position} of stubs){
                this.moveStub(el, position.angle, position.length);
            }
        }

        /**
         * @returns {number}    area shared by two boxes {x1, y1, x2, y2}
         */
        static rectOverlap(a, b){
            return Math.max(0, Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1)) *
                Math.max(0, Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1));
        }

        /**
         * @returns {number}    smallest angle between two directions (radians)
         */
        static angleDiff(a, b){
            return Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b)));
        }

        /**
         * @param stubEl
         * @returns {string[]}      text of the tag lines
         */
        static getStubLines(stubEl){
            let spans = [...stubEl.pfLabelEl.children];
            let second = spans.indexOf(stubEl.pfSecondLineEl);
            return (second < 0 ? [spans] : [spans.slice(0, second), spans.slice(second)])
                .map(line => line.map(span => span.textContent).join(''));
        }

        /**
         * stub end and label position for an angle and length (base px, relative to the node)
         * @param angle
         * @param length
         * @returns {{x2: number, y2: number, x: number, y: number, anchor: string}}
         */
        static getStubGeometry(angle, length){
            let cos = Math.cos(angle), sin = Math.sin(angle);
            let x2 = Math.round(cos * length);
            let y2 = Math.round(sin * length);
            return {
                x2, y2,
                x: x2 + cos * (RegionMap.stubTagGap + RegionMap.stubTagPadX * Math.abs(cos)),
                y: y2 + sin * RegionMap.stubTagGap + 3 + (sin > 0.5 ? 4 : (sin < -0.5 ? -2 : 0)),
                anchor: cos > 0.35 ? 'start' : (cos < -0.35 ? 'end' : 'middle')
            };
        }

        /**
         * move a drawn stub (line, end dot, label, tag) to another angle and length
         * @param stubEl
         * @param angle
         * @param length
         */
        moveStub(stubEl, angle, length){
            let geo = RegionMap.getStubGeometry(angle, length);
            for(let lineEl of stubEl.querySelectorAll('line')){
                lineEl.setAttribute('x2', geo.x2);
                lineEl.setAttribute('y2', geo.y2);
            }
            let dotEl = stubEl.querySelector('circle');
            dotEl.setAttribute('cx', geo.x2);
            dotEl.setAttribute('cy', geo.y2);
            stubEl.pfLabelEl.setAttribute('x', geo.x);
            stubEl.pfLabelEl.setAttribute('y', geo.y - (stubEl.pfSecondLineEl ? RegionMap.stubTagLine / 2 : 0));
            if(stubEl.pfSecondLineEl){
                stubEl.pfSecondLineEl.setAttribute('x', geo.x);
            }
            stubEl.pfLabelEl.setAttribute('text-anchor', geo.anchor);
            stubEl.pfAngle = angle;
            stubEl.pfEnd = {x: geo.x2, y: geo.y2};
            // the tag box follows the text
            stubEl.pfTagFitted = false;
            this.fitStubTag(stubEl);
        }

        /**
         * size the tag (box behind a stub label) to its text. Needs a rendered svg: retried on every placement
         * @param stubEl
         */
        fitStubTag(stubEl){
            if(stubEl.pfTagFitted || !stubEl.pfLabelEl || !stubEl.pfTagEl){
                return;
            }
            let box = stubEl.pfLabelEl.getBBox();
            if(box && box.width){
                let padX = RegionMap.stubTagPadX, padY = RegionMap.stubTagPadY;
                let rect = {x: box.x - padX, y: box.y - padY, width: box.width + 2 * padX, height: box.height + 2 * padY};
                let setRect = (el, attrs) => Object.entries(attrs).forEach(([key, value]) => el.setAttribute(key, value));
                setRect(stubEl.pfTagEl, rect);
                // time left: fill from the left, same box, as wide as the share of the lifetime left
                if(stubEl.pfFillEl){
                    setRect(stubEl.pfTrackEl, rect);
                    setRect(stubEl.pfFillEl, Object.assign({}, rect, {width: Math.max(0, rect.width * stubEl.pfTimeLeft)}));
                }
                stubEl.pfTagFitted = true;
                // pip on the top right corner of the tag: wormholes known inside the destination
                if(stubEl.pfWhCount){
                    if(stubEl.pfPipEl){
                        stubEl.pfPipEl.remove();        // moved stub: fitted again
                    }
                    let pipEl = stubEl.pfPipEl = RegionMap.newWormholeCountPip(stubEl.pfWhCount, stubEl.pfTagEl.getAttribute('class'));
                    pipEl.setAttribute('transform', `translate(${rect.x + rect.width},${rect.y})`);
                    stubEl.append(pipEl);
                }
            }
        }

        /**
         * pill with the wormhole swirl and a count, centered on 0,0
         * @param count
         * @param cls       classes of the tag: same fill and border
         * @returns {SVGGElement}
         */
        static newWormholeCountPip(count, cls){
            let width = 18 + 5 * String(count).length;
            let pipEl = svgEl('g', {class: 'pf-region-map-whpip'});
            let textEl = svgEl('text', {x: width / 2 - 4, y: 0, 'text-anchor': 'end', 'dominant-baseline': 'central'});
            textEl.textContent = count;
            pipEl.append(
                svgEl('rect', {class: cls, x: -width / 2, y: -6, width, height: 12, rx: 6}),
                svgEl('path', {d: RegionMap.whGlyphPath, transform: `translate(${7 - width / 2},0) scale(0.85)`}),
                textEl
            );
            return pipEl;
        }

        /**
         * probably open wormholes known in a system (signatures, connections, EVE-Scout), without the one you come
         * through
         * @param systemId      CCP systemId
         * @param entrance      the connection that leads there
         * @param mapData       getMapData()
         * @param eveScout      getEveScoutWormholes()
         * @returns {number}    0: also if the system is not on the map
         */
        static getOpenWormholeCount(systemId, entrance, mapData, eveScout){
            let rows = RegionMap.getWormholes(mapData.systems.get(systemId), mapData);
            RegionMap.mergeEveScoutRows(rows, eveScout.rows.get(systemId));
            RegionMap.addUnlinkedWormholes(rows, systemId, mapData);
            let open = rows.filter(row => row.scope === 'wh' && row.state !== 'gone' && row.connectionId !== entrance.id);
            // no signature linked to the entrance on this side: one of the unlinked signatures is the entrance
            let unlinkedEntrance = entrance.scope === 'wh' && !rows.some(row => row.connectionId === entrance.id && row.name) &&
                open.some(row => row.name && !row.connectionId);
            return open.length - (unlinkedEntrance ? 1 : 0);
        }

        /**
         * add rows for the wormhole connections of a system without a linked signature on its side
         * @param rows          getWormholes() rows, changed in place
         * @param systemId      CCP systemId
         * @param mapData       getMapData()
         */
        static addUnlinkedWormholes(rows, systemId, mapData){
            for(let connection of mapData.connections){
                if(connection.scope === 'wh' && [connection.source, connection.target].some(end => end.systemId === systemId) &&
                    !rows.some(row => row.connectionId === connection.id)){
                    rows.push(RegionMap.getConnectionWormhole(connection, systemId, mapData));
                }
            }
        }

        /**
         * add EVE-Scout rows: one replaces the not yet linked signature with the same ID
         * @param rows          getWormholes() rows, changed in place
         * @param eveScoutRows
         */
        static mergeEveScoutRows(rows, eveScoutRows = []){
            for(let row of eveScoutRows){
                let index = rows.findIndex(wh => !wh.connectionId && row.name &&
                    (wh.name || '').toLowerCase().startsWith(row.name.slice(0, 3)));
                if(index < 0){
                    rows.push(row);
                }else{
                    rows[index] = row;
                }
            }
        }

        /**
         * stub label boxes in svg units (obstacles for system labels)
         * @returns {Array<{x1: number, y1: number, x2: number, y2: number}>}
         */
        getStubLabelRects(){
            let scale = this._nodeScale || 1;
            let rects = [];
            for(let stubEl of this._whLayerEl.querySelectorAll('.pf-region-map-wh-stub')){
                let box = stubEl.pfTagEl ? (this.fitStubTag(stubEl), stubEl.pfTagEl.getBBox()) : null;
                if(box && box.width && stubEl.pfNode){
                    let n = stubEl.pfNode;
                    rects.push({x1: n.x + box.x * scale, y1: n.y + box.y * scale, x2: n.x + (box.x + box.width) * scale, y2: n.y + (box.y + box.height) * scale});
                }
            }
            return rects;
        }

        /**
         * move label blocks (name + wormhole destinations) of visible labels so they do not cover other systems,
         * wormhole labels or each other: below (default), above, right or left of the dot, else the least covered
         */
        placeLabels(){
            if(!this._layout || !this.isVisible()){
                return;
            }
            let scale = this._nodeScale || 1;
            let labelsOn = this._svgEl.classList.contains('pf-region-map-labels');
            let nodes = [...this._layout.nodes.values()];

            // obstacles in svg units: dots
            let rects = [];
            let eye = RegionMap.getJoveEyeRect();
            for(let node of nodes){
                let dotHalf = (RegionMap.dotRadius + 3 + RegionMap.getKillPad(node.el)) * scale;
                rects.push({x1: node.x - dotHalf, y1: node.y - dotHalf, x2: node.x + dotHalf, y2: node.y + dotHalf, node});
                // pilots badges (top corners): no node, so they also keep the system's own name away
                for(let badgeEl of node.el.querySelectorAll('.pf-region-map-badge')){
                    let rect = RegionMap.getCountBadgeRect(badgeEl);
                    rects.push({x1: node.x + rect.x1 * scale, y1: node.y + rect.y1 * scale,
                        x2: node.x + rect.x2 * scale, y2: node.y + rect.y2 * scale});
                }
                // Jove frame eye: no node either (not drawn on the selected system)
                let classes = node.el.classList;
                if(classes.contains('pf-region-map-node-jove') && !classes.contains('pf-region-map-node-active')){
                    rects.push({
                        x1: node.x + eye.x1 * scale, y1: node.y + eye.y1 * scale,
                        x2: node.x + eye.x2 * scale, y2: node.y + eye.y2 * scale
                    });
                }
            }
            // site view: wormholes are hidden, they take no space
            if(!this._siteGroup){
                rects.push(...this.getStubLabelRects());
            }

            // current location and selected system first, then systems with wormholes
            let rank = node => node.el.classList.contains('pf-region-map-node-current') ||
                node.el.classList.contains('pf-region-map-node-active') ? 0 :
                (node.el.classList.contains(this._siteGroup ? 'pf-region-map-node-sites' : 'pf-region-map-node-wh') ? 1 : 2);
            nodes.sort((a, b) => rank(a) - rank(b));

            let r = RegionMap.dotRadius;
            let tagMargin = 4 * scale;
            this._siteLeaderLayerEl.replaceChildren();
            let leaders = [];                       // of the site cards placed so far: {a, b}
            let crossCost = (20 * scale) ** 2;      // a label over the leader line of a site card
            for(let node of nodes){
                let blockEl = node.labelBlockEl;
                if(!blockEl){
                    continue;
                }
                let shown = labelsOn || rank(node) === 0 || node.el.classList.contains('pf-region-map-node-sites');
                if(!shown){
                    blockEl.removeAttribute('transform');
                    continue;
                }
                let box = blockEl.getBBox();
                if(!box.width){
                    continue;
                }
                let midY = -box.y - box.height / 2;
                if(node.el.classList.contains('pf-region-map-node-sites')){
                    this.placeSiteCard(node, box, scale, rects, leaders);
                    continue;
                }
                // a wide kill frame (Jove system, selected): the name keeps a bit more distance
                let pad = RegionMap.getKillPad(node.el);
                let candidates = [
                    [0, pad],                                       // below
                    [0, -(r + 3 + pad) - (box.y + box.height)],     // above
                    [r + 5 + pad - box.x, midY],                    // right
                    [-(r + 5 + pad) - (box.x + box.width), midY]    // left
                ];
                let best = candidates[0], bestCost = Infinity;
                for(let [dx, dy] of candidates){
                    let rect = {
                        x1: node.x + (box.x + dx) * scale, y1: node.y + (box.y + dy) * scale,
                        x2: node.x + (box.x + box.width + dx) * scale, y2: node.y + (box.y + box.height + dy) * scale
                    };
                    let cost = 0;
                    cost += crossCost * leaders.filter(other => RegionMap.segmentHitsRect(other.a, other.b, rect)).length;
                    for(let other of rects){
                        if(other.node !== node){
                            // wormhole tags (connectionId): a margin, a label should not touch them either
                            let box = other.connectionId === undefined ? other : {
                                x1: other.x1 - tagMargin, y1: other.y1 - tagMargin, x2: other.x2 + tagMargin, y2: other.y2 + tagMargin};
                            cost += RegionMap.rectOverlap(rect, box) * (other.weight || 1);
                        }
                    }
                    if(cost < bestCost){
                        bestCost = cost;
                        best = [dx, dy, rect];
                    }
                    if(!cost){
                        break;
                    }
                }
                blockEl.setAttribute('transform', best[0] || best[1] ? `translate(${best[0]},${best[1]})` : '');
                rects.push(best[2]);
            }
        }

        /**
         * line from a system to its site card: dot edge -> closest point of the card
         * @param node
         * @param rect      card, svg units
         * @param radius    dot radius, svg units
         * @returns {{a: {x, y}, b: {x, y}}}
         */
        static getSiteLeader(node, rect, radius){
            let b = {x: Math.min(Math.max(node.x, rect.x1), rect.x2), y: Math.min(Math.max(node.y, rect.y1), rect.y2)};
            let length = Math.hypot(b.x - node.x, b.y - node.y) || 1;
            return {a: {x: node.x + (b.x - node.x) / length * radius, y: node.y + (b.y - node.y) / length * radius}, b};
        }

        /**
         * place a site card around its system and draw its leader line: the cheapest of many spots
         * -> worst: a line through a system or card (reads as the card of that system), then covering things,
         * then gate lines (a leader must not look like part of one), then the distance
         * @param node
         * @param box       label block box relative to the system, base px
         * @param scale     node scale
         * @param rects     obstacles so far (dots have a node), the card gets added
         * @param leaders   leader lines so far, the card's one gets added
         */
        placeSiteCard(node, box, scale, rects, leaders){
            let r = RegionMap.dotRadius;
            let w = box.width, h = box.height;
            let gates = this._gateSegments || [];
            let others = rects.filter(other => other.node !== node);
            let best = null;
            [24, 36, 52, 72, 96].forEach((gap, ring) => {     // leader length, base px: never shorter than the first
                for(let step = 0; step < 16; step++){
                    let angle = step * Math.PI / 8;         // 0: right, clockwise
                    // card center: its closest point "gap" away from the dot edge in this direction (also diagonal)
                    let cos = Math.cos(angle), sin = Math.sin(angle);
                    let side = value => Math.abs(value) < 0.01 ? 0 : Math.sign(value);
                    let cx = cos * (r + gap) + side(cos) * w / 2, cy = sin * (r + gap) + side(sin) * h / 2;
                    let dx = cx - w / 2 - box.x, dy = cy - h / 2 - box.y;
                    let rect = {
                        x1: node.x + (cx - w / 2) * scale, y1: node.y + (cy - h / 2) * scale,
                        x2: node.x + (cx + w / 2) * scale, y2: node.y + (cy + h / 2) * scale
                    };
                    let leader = RegionMap.getSiteLeader(node, rect, r * scale);
                    let cost = ring * 0.6;
                    for(let other of others){
                        let overlap = RegionMap.rectOverlap(rect, other) / (w * h * scale * scale);
                        if(overlap){
                            cost += (other.node ? 12 : 8) + overlap * 20;
                        }
                        // rects around the start of the leader: marks of the own system
                        let own = leader.a.x > other.x1 && leader.a.x < other.x2 && leader.a.y > other.y1 && leader.a.y < other.y2;
                        if(!own && RegionMap.segmentHitsRect(leader.a, leader.b, other)){
                            cost += 40;
                        }
                    }
                    for(let other of leaders){
                        cost += RegionMap.segmentHitsRect(other.a, other.b, rect) ? 20 : 0;
                        cost += RegionMap.segmentsCross(leader.a, leader.b, other.a, other.b) ? 20 : 0;
                    }
                    for(let gate of gates){
                        cost += RegionMap.segmentHitsRect(gate.a, gate.b, rect) ? 2 : 0;
                        cost += RegionMap.segmentsCross(leader.a, leader.b, gate.a, gate.b) ? 2 : 0;
                    }
                    // leader along a gate line of this system
                    if((node.angles || []).some(gateAngle => RegionMap.angleDiff(angle, gateAngle) < 0.35)){
                        cost += 4;
                    }
                    if(!best || cost < best.cost){
                        best = {cost, dx, dy, rect, leader};
                    }
                }
            });

            node.labelBlockEl.setAttribute('transform', `translate(${best.dx},${best.dy})`);
            rects.push(best.rect);
            leaders.push(best.leader);
            this._siteLeaderLayerEl.append(svgEl('line', {
                class: 'pf-region-map-siteleader' + (node.labelBlockEl.querySelector('.pf-region-map-sitecard-top') ?
                    ' pf-region-map-siteleader-top' : ''),
                x1: best.leader.a.x, y1: best.leader.a.y, x2: best.leader.b.x, y2: best.leader.b.y
            }));
        }

        /**
         * short age text: "5m", "3h", "2d"
         * @param seconds
         * @returns {string}
         */
        static formatAge(seconds){
            if(seconds < 3600){
                return `${Math.max(1, Math.round(seconds / 60))}m`;
            }
            if(seconds < 86400 * 2){
                return `${Math.round(seconds / 3600)}h`;
            }
            return `${Math.round(seconds / 86400)}d`;
        }

        /**
         * css class for a wormhole connection: color by mass state, dashed if marked EOL
         * @param connection
         * @returns {string}
         */
        static getConnectionClass(connection, state = ''){
            let types = connection.types;
            let eol = types.some(type => type.startsWith('wh_eol'));
            let cls = [`pf-region-map-wh`, `pf-region-map-wh-${connection.scope}`];
            if(connection.scope === 'wh'){
                // same state (color) as the linked signature, else from the connection itself
                cls.push(`pf-region-map-whstate-${state || RegionMap.getConnectionState(connection)}`);
            }
            if(eol){
                cls.push('pf-region-map-wh-eol');
            }
            return cls.join(' ');
        }

        /**
         * connection marked as almost closed: under 1h left (<1h) or past its end (0h)
         * @param types     connection types
         * @returns {boolean}
         */
        static isMarkedClosing(types){
            return types.includes('wh_eol2') || types.includes('wh_eol3');
        }

        /**
         * wormhole state (color) of a connection without a linked signature: mass, unless marked almost closed
         * @param connection
         * @returns {string}
         */
        static getConnectionState(connection){
            let types = connection.types;
            if(RegionMap.isMarkedClosing(types)){
                return 'closing';
            }
            if(types.includes('wh_critical')){
                return 'critical';
            }
            if(types.includes('wh_reduced')){
                return 'reduced';
            }
            return 'normal';
        }

        /**
         * @param connection    see getMapData()
         * @param row           getWormholes() row of the connection, wormholes only
         * @returns {boolean}   line (or stub) drawn
         */
        isConnectionShown(connection, row){
            if(connection.scope === 'wh'){
                return this.isWhShown(row);
            }
            return connection.scope !== 'jumpbridge' || this.isFeatureShown('jumpBridges');
        }

        /**
         * @param row   getWormholes() row
         * @returns {boolean}   wormholes of this color are not hidden (features tool)
         */
        isWhShown(row){
            return this.isFeatureShown(RegionMap.getFilterKey(row));
        }

        /**
         * color filter of a wormhole: the most urgent of its mass (line color) and time left (tag color)
         * @param row   getWormholes() row
         * @returns {string}    RegionMap.features key
         */
        static getFilterKey(row){
            if(row.state === 'gone'){
                return 'whGrey';
            }
            let timeLevel = RegionMap.getTimeLevel(row);
            if(row.state === 'critical' || row.state === 'closing' || timeLevel === 'eol'){
                return 'whRed';
            }
            return row.state === 'reduced' || timeLevel === 'late' ? 'whYellow' : 'whGreen';
        }

        /**
         * draw dynamic data: wormholes, mapped systems, characters, current location, selected system
         */
        drawOverlays(){
            if(!this._layout){
                return;
            }

            let nodes = this._layout.nodes;
            let mapData = this.getMapData();
            this.updateExtraSystems(mapData);
            let locationId = Util.getCurrentLocationData().id || 0;
            // wormhole state of linked signatures -> lines and rows use the same color as the icon
            let whByConnection = new Map();     // connectionId => row of a linked signature
            let viewCounts = {};
            let whRowsByNode = new Map();       // node => rows (wormhole signatures)
            let whSizeByConnection = new Map(); // connectionId => size of the linked signature's wormhole type
            let whGoneByConnection = new Map(); // connectionId => all linked signatures probably closed

            let eveScout = this.getEveScoutWormholes(mapData);
            let drawnConnections = [...mapData.connections, ...eveScout.connections];

            let killData = this._killData || {kills: {}, offset: 0};
            let feedKills = new Map();          // systemId => kill times
            for(let {systemId, time} of RegionMap._feedKills.values()){
                feedKills.set(systemId, [...(feedKills.get(systemId) || []), time]);
            }

            // nodes --------------------------------------------------------------------------------------------------
            for(let [systemId, node] of nodes){
                let el = node.el;
                el.classList.toggle('pf-region-map-node-mapped', mapData.systems.has(systemId) || mapData.drawnSystemIds.has(systemId));
                el.classList.toggle('pf-region-map-node-current', systemId === locationId);
                el.classList.toggle('pf-region-map-node-active', systemId === mapData.activeSystemId);

                // scan age: when signatures were last pasted/added -----------------------------------------------------
                let lastScanned = Util.getObjVal(mapData.systems.get(systemId) || {}, 'lastScanned') || 0;
                // -> only systems of this region: border systems (other regions) keep their plain security color
                let scanAge = lastScanned ? Math.max(0, Date.now() / 1000 - lastScanned) : Infinity;
                let scanLevel = node.border || !this.isFeatureShown('scanAge') ? '' : RegionMap.getScanLevel(scanAge);
                for(let level of RegionMap.scanLevels){
                    el.classList.toggle(`pf-region-map-scan-${level}`, level === scanLevel);
                }

                // second label line: signatures still to scan ---------------------------------------------------------
                let signatureSummary = Util.getObjVal(mapData.systems.get(systemId) || {}, 'signatureSummary');
                let toScan = signatureSummary ? signatureSummary.unknown || 0 : 0;
                let showScan = toScan && !node.border && !node.system.extra && this.isFeatureShown('scanAge');
                node.scanLabelEl.textContent = showScan ? `${toScan} to scan` : '';
                let siteRows = [];
                let systemData = mapData.systems.get(systemId);
                for(let group of RegionMap.siteGroups){
                    let rows = RegionMap.getSiteRows(systemData, group.key);
                    viewCounts[group.key] = rows.reduce((sum, row) => sum + row.count, viewCounts[group.key] || 0);
                    if(group.key === this._siteGroup){
                        siteRows = rows;
                    }
                }
                this.setSiteCard(node, siteRows);

                // wormholes (from signatures) ---------------------------------------------------------------------
                let wormholes = RegionMap.getWormholes(mapData.systems.get(systemId), mapData);
                RegionMap.mergeEveScoutRows(wormholes, eveScout.rows.get(systemId));
                let marked = wormholes.filter(wh => !wh.expired);       // system icon and view count
                viewCounts[''] = (viewCounts[''] || 0) + marked.length;
                if(wormholes.length){
                    whRowsByNode.set(node, [...wormholes]);
                }
                for(let wh of wormholes){
                    if(wh.connectionId){
                        // closed only if every linked signature says so (one side may be fresher)
                        whGoneByConnection.set(wh.connectionId, wh.state === 'gone' && whGoneByConnection.get(wh.connectionId) !== false);
                        whByConnection.set(wh.connectionId, wh);
                        if(wh.size){
                            whSizeByConnection.set(wh.connectionId, wh.size);
                        }
                    }
                }
                // probably closed wormholes (older than their lifetime): grey icon only (no glow, line or tag), and only
                // when the system has no other wormholes ('gone' is last in whStateOrder). No icon once closed for whGoneTime
                // -> hidden colors (features tool) do not count
                let shownWh = marked.filter(wh => this.isWhShown(wh));
                let whState = shownWh.length ? RegionMap.whStateOrder.find(state => shownWh.some(wh => wh.state === state)) : '';
                for(let state of RegionMap.whStateOrder){
                    el.classList.toggle(`pf-region-map-wh-${state}`, whState === state);
                }
                el.classList.toggle('pf-region-map-node-wh', shownWh.length > 0);
                // icon and glow red: a wormhole here has under 4h left (like its tag border)
                el.classList.toggle('pf-region-map-wh-lowtime', this.isFeatureShown('timeLeft') &&
                    shownWh.some(wh => RegionMap.getTimeLevel(wh) === 'eol'));
                let jove = this.isFeatureShown('jove') && !!Util.getObjVal(mapData.systems.get(systemId) || {}, 'jove');
                el.classList.toggle('pf-region-map-node-jove', jove);
                // Jove Observatory frame around the dot: only built for Jove systems (the class shows/hides it)
                if(jove && !el.querySelector('.pf-region-map-jove')){
                    let joveEl = svgEl('g', {class: 'pf-region-map-jove'});
                    joveEl.innerHTML = RegionMap.getJoveSvg();
                    // under the selected ring (just outside the frame)
                    el.insertBefore(joveEl, el.querySelector('.pf-region-map-ring'));
                }

                this.setKillFrame(node, this.isFeatureShown('kills') ?
                    RegionMap.mergeKillTimes(killData.kills[systemId], feedKills.get(systemId)) : [], killData.offset);

                // hidden: only your own location keeps its badges
                let pilots = this.isFeatureShown('pilots') || systemId === locationId ?
                    (mapData.pilots.get(systemId) || []) : [];
                let dockedCount = pilots.filter(pilot => pilot.docked).length;
                let spaceCount = pilots.length - dockedCount;
                // your location: green circle around a pilots badge (at least you are there)
                let selfDocked = systemId === locationId &&
                    !!(Util.getCurrentCharacterData('log.station.id') || Util.getCurrentCharacterData('log.structure.id'));
                if(systemId === locationId && !pilots.length){
                    [spaceCount, dockedCount] = selfDocked ? [0, 1] : [1, 0];
                }
                // map data can lag behind your own location: always highlight a pill that is there
                let ownDocked = selfDocked ? dockedCount > 0 : !spaceCount;
                for(let [docked, count] of [[false, spaceCount], [true, dockedCount]]){
                    let badgeEl = el.querySelector(docked ?
                        '.pf-region-map-badge-docked' : '.pf-region-map-badge:not(.pf-region-map-badge-docked)');
                    if(!count){
                        if(badgeEl){
                            badgeEl.remove();
                        }
                    }else if(badgeEl){
                        RegionMap.setCountBadge(badgeEl, count);
                    }else{
                        let {x, y} = RegionMap.badgePosition;
                        el.insertAdjacentHTML('beforeend', RegionMap.getCountBadgeSvg(count, docked ? -x : x, y, 1, docked));
                        badgeEl = el.lastElementChild;
                    }
                    // your location: only the pill you are counted in is highlighted
                    if(count){
                        badgeEl.classList.toggle('pf-region-map-badge-other', systemId === locationId && docked !== ownDocked);
                    }
                }
            }

            let activeNode = nodes.get(mapData.activeSystemId);
            let isShown = connection => this.isConnectionShown(connection, whByConnection.get(connection.id) ||
                (connection.scope === 'wh' ? RegionMap.getConnectionWormhole(connection, connection.source.systemId, mapData) : null));

            // wormholes ----------------------------------------------------------------------------------------------
            this._whLayerEl.replaceChildren();
            // placed tags and wormhole line pieces (svg units): obstacles for the next ones, see getCurveBend().
            // Curves between region systems first (their ends are fixed), then the stubs around them (placeStubs())
            let placed = {rects: [], segments: []};
            let curveBends = new Map();     // connectionId => bend
            for(let connection of drawnConnections){
                let a = nodes.get(connection.source.systemId);
                let b = nodes.get(connection.target.systemId);
                if(a && b && !whGoneByConnection.get(connection.id) &&
                    isShown(connection)){
                    curveBends.set(connection.id, this.getCurveBend(a, b, placed));
                }
            }
            let whCount = 0;

            for(let connection of drawnConnections){
                let a = nodes.get(connection.source.systemId);
                let b = nodes.get(connection.target.systemId);
                if(!a && !b){
                    continue;
                }
                let cls = RegionMap.getConnectionClass(connection, (whByConnection.get(connection.id) || {}).state);

                // rows (Scanning module, region report): connections without a linked signature on that side
                // -> wormholes only: jump bridges are added to the Scanning module rows below, not to the report
                for(let [node, systemId] of [[a, connection.source.systemId], [b, connection.target.systemId]]){
                    // EVE-Scout rows are already added with the signatures
                    if(node && connection.scope === 'wh' && !connection.eveScout){
                        let rows = whRowsByNode.get(node) || [];
                        if(!rows.some(row => row.connectionId === connection.id)){
                            rows.push(RegionMap.getConnectionWormhole(connection, systemId, mapData));
                            whRowsByNode.set(node, rows);
                        }
                    }
                }

                // probably closed or hidden (color, jump bridge): row only, no line
                if(whGoneByConnection.get(connection.id) ||
                    !isShown(connection)){
                    continue;
                }
                if(connection.scope === 'wh'){
                    whCount++;      // jump bridges and stargates are drawn, but are not wormholes
                }

                if(a && b){
                    // both ends on this region map -> curved line
                    let {c: {x: cx, y: cy}} = RegionMap.getCurve(a, b, curveBends.get(connection.id), 1);
                    let groupEl = svgEl('g', {class: 'pf-region-map-wh-link', 'data-connection-id': connection.id});
                    let mid = {x: (a.x + 2 * cx + b.x) / 4, y: (a.y + 2 * cy + b.y) / 4};     // middle of the curve
                    let lineSides = [a, b].flatMap(node => (whRowsByNode.get(node) || [])
                        .filter(row => row.connectionId === connection.id).map(row => ({node, row})));
                    // click: select the side with a signature ID, if any (its Scanning module edits the wormhole)
                    // -> already selected: the other end
                    let lineNode = (lineSides.find(side => side.row.name) || lineSides[0] || {node: a}).node;
                    if(lineNode.system.id === mapData.activeSystemId){
                        lineNode = lineNode === a ? b : a;
                    }
                    groupEl.dataset.destSystemId = lineNode.system.id;
                    let d = `M${a.x},${a.y} Q${cx},${cy} ${b.x},${b.y}`;
                    groupEl.append(svgEl('path', {d, class: 'pf-region-map-wh-hit'}), svgEl('path', {d, class: cls}));
                    // interesting ("wanted") wormhole: icons at the middle of the line
                    let lineIcons = [...new Set(lineSides.map(side => RegionMap.getInterestIcons(side.row)).join(''))].join('');
                    if(lineIcons){
                        // middle of the curve, scaled like the nodes (zoom, see applyScale())
                        let iconEl = svgEl('text', {class: 'pf-region-map-wh-icons', 'text-anchor': 'middle', 'dominant-baseline': 'central'});
                        iconEl.pfNode = mid;
                        iconEl.setAttribute('transform', this.getNodeTransform(iconEl.pfNode));
                        iconEl.textContent = lineIcons;
                        groupEl.append(iconEl);
                    }
                    this._whLayerEl.append(groupEl);
                }else{
                    // one end outside -> short "stub" with the other system name
                    let node = a || b;
                    let other = a ? connection.target : connection.source;
                    let stubRows = (whRowsByNode.get(node) || []).filter(row => row.connectionId === connection.id);
                    let row = stubRows.find(row => row.name) || stubRows[0];
                    let icons = RegionMap.getInterestIcons(row);        // interesting ("wanted") wormhole
                    let {security, name} = RegionMap.getLabelParts(RegionMap.getSystemLabel(other), other.security);
                    // size: from the connection, else from the linked signature's wormhole type
                    let sizeType = connection.types.find(type => type.startsWith('wh_jump_mass_'));
                    let size = sizeType && Init.wormholeSizes[sizeType] ? Init.wormholeSizes[sizeType].label :
                        (whSizeByConnection.get(connection.id) || '');

                    // base px, relative to the node (scaled like the node). Placed later, all together (placeStubs())
                    let angle = -Math.PI / 2, length = RegionMap.dotRadius + RegionMap.stubLengths[0];
                    let {x2, y2, x: textX, y: textY, anchor} = RegionMap.getStubGeometry(angle, length);

                    let groupEl = svgEl('g', {class: cls + ' pf-region-map-wh-stub', transform: this.getNodeTransform(node), 'data-connection-id': connection.id});
                    groupEl.pfNode = node;
                    groupEl.pfAngle = angle;
                    groupEl.pfEnd = {x: x2, y: y2};
                    // label outside the stub end, anchored away from the system
                    let textEl = svgEl('text', {
                        x: textX,
                        y: textY,
                        'text-anchor': anchor
                    });
                    // label in a tag (pill with a border in the wormhole color): not mistaken for a system name
                    let tagEl = svgEl('rect', {class: 'pf-region-map-wh-tag', rx: 4, ry: 4});
                    groupEl.pfLabelEl = textEl;
                    groupEl.pfTagEl = tagEl;
                    // time left of the lifetime: fill from the left, shrinking, colored by the time left (see getTimeLevel())
                    let showTime = this.isFeatureShown('timeLeft');
                    let timeLevel = row && showTime ? RegionMap.getTimeLevel(row) : '';
                    let fillEl = timeLevel ? svgEl('rect', {class: `pf-region-map-wh-tagfill pf-region-map-timefill-${timeLevel}`, rx: 4, ry: 4}) : null;
                    // elapsed part: the whole tag, faint in the same color
                    let trackEl = timeLevel ? svgEl('rect', {class: `pf-region-map-wh-tagtrack pf-region-map-timefill-${timeLevel}`, rx: 4, ry: 4}) : null;
                    // tag border: time left too (grey if unknown), the line keeps the wormhole state (mass) color
                    if(showTime){
                        tagEl.classList.add(`pf-region-map-wh-tag-time-${timeLevel || 'unknown'}`);
                    }
                    groupEl.pfTrackEl = trackEl;
                    groupEl.pfFillEl = fillEl;
                    groupEl.pfTimeLeft = row && row.used !== null ? 1 - row.used : 0;
                    // line 1: destination light (readable on any background), size muted
                    // line 2 (wormhole space): the destination's statics, then shattered and effect written out
                    let addSpans = spans => {
                        for(let [cls, content, attrs] of spans){
                            let spanEl = svgEl('tspan', Object.assign(cls ? {class: cls} : {}, attrs));
                            spanEl.textContent = content;
                            textEl.append(spanEl);
                        }
                    };
                    addSpans([['', icons ? `${icons} ` : ''],
                        [`pf-region-map-sysmark ${Util.getSecurityClassForSystem(security)}`, security],
                        ['', `${security && name ? ' ' : ''}${name}`],
                        ['pf-region-map-wh-tag-size', size ? ` ${size}` : '']].filter(([, content]) => content));
                    let marks = this.isFeatureShown('systemInfo') ? RegionMap.getSystemInfoMarks(other) : [];
                    let spans = marks.flatMap((mark, i, marks) => [
                        ...(i ? [['pf-region-map-wh-tag-size', mark.kind === 'static' && marks[i - 1].kind === 'static' ? ' ' : ' · ']] : []),
                        [`pf-region-map-sysmark ${mark.cls}`, mark.name]
                    ]);
                    if(spans.length){
                        // first span of line 2: back to the label's x, one line down (see moveStub())
                        spans[0] = [spans[0][0], spans[0][1], {x: textX, dy: RegionMap.stubTagLine}];
                        textEl.setAttribute('y', textY - RegionMap.stubTagLine / 2);
                        addSpans(spans);
                        groupEl.pfSecondLineEl = textEl.querySelector('tspan[dy]');
                    }
                    // EVE-Scout destination outside the region and not on the map: nothing to select
                    if(other.systemId && (!connection.eveScout || mapData.systems.has(other.systemId))){
                        groupEl.dataset.destSystemId = other.systemId;
                    }
                    groupEl.classList.toggle('pf-region-map-wh-wanted', !!icons);
                    groupEl.pfWhCount = this.isFeatureShown('whCount') ?
                        RegionMap.getOpenWormholeCount(other.systemId, connection, mapData, eveScout) : 0;
                    groupEl.append(
                        svgEl('line', {x1: 0, y1: 0, x2: x2, y2: y2, class: 'pf-region-map-wh-hit'}),
                        svgEl('line', {x1: 0, y1: 0, x2: x2, y2: y2}),
                        svgEl('circle', {cx: x2, cy: y2, r: 3}),
                        tagEl,
                        ...(fillEl ? [trackEl, fillEl] : []),
                        textEl
                    );
                    this._whLayerEl.append(groupEl);
                }
            }

            this.placeStubs(placed.segments);

            // region report (share button): systems of this region, interesting wormholes that are not closed or mass critical
            // -> low time (EOL, <4h) ones too: the row shows the ⌛ stage and when it closes. Not when that time ran
            //    out (EOL never gets "gone", zombie) or is unknown
            this._reportSystems = [...whRowsByNode]
                .filter(([node]) => !node.border)
                .map(([node, rows]) => ({
                    name: node.system.name,
                    lastScanned: Util.getObjVal(mapData.systems.get(node.system.id) || {}, 'lastScanned') || 0,
                    rows: rows
                        .filter(row => row.state !== 'gone' && !row.critical && !(row.timeEol && !row.closes))
                        .map(row => Object.assign({}, row, {tags: RegionMap.getInterest(row)}))
                        .filter(row => row.tags.length)
                }))
                .filter(system => system.rows.length)
                .sort((x, y) => x.name.localeCompare(y.name));

            // wormholes of the selected system (editable), also without wormholes -> "Wormholes" module below the map
            let systemWormholes = null;
            // -> also systems of the map outside the region (a clicked wormhole tag): rows from the map data
            let activeData = mapData.systems.get(mapData.activeSystemId);
            if(activeNode || activeData){
                let system = activeNode ? activeNode.system : {id: mapData.activeSystemId, name: activeData.name};
                let rows = activeNode ? whRowsByNode.get(activeNode) || [] : RegionMap.getWormholes(activeData, mapData);
                if(!activeNode){
                    RegionMap.addUnlinkedWormholes(rows, system.id, mapData);
                }
                rows.sort((x, y) => RegionMap.whStateOrder.indexOf(x.state) - RegionMap.whStateOrder.indexOf(y.state) ||
                    x.label.localeCompare(y.label));
                let systemData = mapData.systems.get(system.id) || {};
                // jump bridges and abyssal connections: listed (scope, detach), they have no rows above
                let others = mapData.connections
                    .filter(connection => connection.scope !== 'wh' && !rows.some(row => row.connectionId === connection.id))
                    .flatMap(connection => [connection.source, connection.target]
                        .filter(end => end.systemId === system.id)
                        .map(() => RegionMap.getConnectionWormhole(connection, system.id, mapData)));
                systemWormholes = {
                    systemId: system.id,
                    name: system.name,
                    rows: [...rows, ...others],
                    pilots: mapData.pilots.get(system.id) || [],
                    lastScanned: Util.getObjVal(systemData, 'lastScanned') || 0,
                    signatures: Util.getObjVal(systemData, 'signatureSummary') || null,     // counts, last scanned by
                    jove: !!Util.getObjVal(systemData, 'jove')
                };
            }
            this.setSystemWormholes(systemWormholes);

            this.setViewCounts(viewCounts);
            this.placeLabels();

            this._infoEl.textContent = `${this._regionData.name} · ${RegionMap.plural(whCount, 'wormhole connection')} in this region` +
                (this.isFeatureShown('kills') && this._killData && !this._killData.ready ? ' · kill data incomplete' : '');
            this._fitEl.firstChild.setAttribute('aria-label', `Fit the whole region (${this._infoEl.textContent})`);  // narrow screens: no info
            this.drawSelected(mapData);
        }

        /**
         * bar for a selected system outside the region (wormhole space, other regions, also border systems): the region
         * systems it connects to on this map (wormholes, jump bridges, stargates), with the number of jumps
         * -> hidden for systems in the region and when nothing is selected (the system modules below the map name it)
         * @param mapData   getMapData()
         */
        drawSelected(mapData){
            let systemId = mapData.activeSystemId;
            let node = systemId ? this._layout.nodes.get(systemId) : null;
            let systemData = systemId ? mapData.systems.get(systemId) : null;
            let outside = !!systemData && (!node || node.border);
            this._selectedEl.classList.toggle('hidden', !outside);
            if(!outside){
                return;
            }
            let regionName = this.regionName || 'this region';
            let entries = this.getRegionEntries(systemId, mapData);
            let parts = [`outside ${regionName}`];
            if(entries.length){
                parts.push(' · via ');
                entries.forEach(({node: entryNode, jumps}, i) => {
                    // click: the map centers on it
                    let el = Object.assign(document.createElement('span'), {
                        className: 'pf-region-map-selected-entry',
                        textContent: entryNode.system.name
                    });
                    el.dataset.centerSystemId = entryNode.system.id;
                    parts.push(i ? ', ' : '', el, ` (${RegionMap.plural(jumps, 'jump')})`);
                });
            }else{
                parts.push(` · not connected to ${regionName} on this map`);
            }
            // only touch the DOM when the text changed (redrawn every few seconds)
            let key = parts.map(part => typeof part === 'string' ? part : `${part.textContent}#${part.dataset.centerSystemId}`).join('');
            if(key !== this._selectedKey){
                this._selectedKey = key;
                this._selectedEl.replaceChildren(...parts);
            }
        }

        /**
         * region systems a system outside the region connects to on this map: shortest chains of wormholes, jump bridges
         * (map connections) and stargates (region data), not through other region systems
         * @param systemId  CCP systemId
         * @param mapData   getMapData()
         * @returns {Array<{node: Object, jumps: number}>}  nearest first
         */
        getRegionEntries(systemId, mapData){
            // all map connections, also stargates (mapData.connections leaves them out)
            let mapLinks = [];
            for(let connection of mapData.connectionsById.values()){
                let source = mapData.systemsById.get(connection.source);
                let target = mapData.systemsById.get(connection.target);
                if(source && target && source.systemId && target.systemId){
                    mapLinks.push([source.systemId, target.systemId]);
                }
            }
            let mapNeighbours = RegionMap.addNeighbours(new Map(), mapLinks);
            let stargateNeighbours = this.getStargateNeighbours();
            let isRegionSystem = id => {
                let node = this._layout.nodes.get(id);
                return !!node && !node.border;
            };
            let entries = [];
            let seen = new Set([systemId]);
            let queue = [[systemId, 0]];
            for(let i = 0; i < queue.length; i++){
                let [id, jumps] = queue[i];
                for(let next of [...(mapNeighbours.get(id) || []), ...(stargateNeighbours.get(id) || [])]){
                    if(seen.has(next)){
                        continue;
                    }
                    seen.add(next);
                    if(isRegionSystem(next)){
                        entries.push({node: this._layout.nodes.get(next), jumps: jumps + 1});
                    }else{
                        queue.push([next, jumps + 1]);
                    }
                }
            }
            return entries.sort((x, y) => x.jumps - y.jumps || x.node.system.name.localeCompare(y.node.system.name));
        }

        /**
         * add links to a neighbours map (both directions)
         * @param neighbours    Map<id, Set<id>>
         * @param links         [[a, b], ...]
         * @returns {Map<number, Set<number>>}
         */
        static addNeighbours(neighbours, links){
            for(let [a, b] of links){
                for(let [x, y] of [[a, b], [b, a]]){
                    if(!neighbours.has(x)){
                        neighbours.set(x, new Set());
                    }
                    neighbours.get(x).add(y);
                }
            }
            return neighbours;
        }

        /**
         * the current character jumped -> select the system if it is not on the map
         * -> systems on the map are selected by the map itself (updateSystemUserData(), map.js)
         */
        followLocation(){
            // -> not getCurrentLocationData(): the header breadcrumb is updated later (animation)
            let systemId = parseInt(Util.getCurrentCharacterData('log.system.id')) || 0;
            let node = this._layout ? this._layout.nodes.get(systemId) : null;
            if(!node || !this.isVisible() || this.getSystemElement(systemId) || systemId === this.getActiveSystemId()){
                return;
            }
            // border systems and "extra" systems belong to other regions
            let regionId = node.system.border || node.system.extra ? 0 : this._regionId;
            if(
                Util.isFollowingTo(this._mapId, regionId) &&
                MapUtil.systemFormsActive(MapUtil.getTabContentElementByMapElement($(this.getMapElement()))) === null
            ){
                this.onSystemClick(systemId);
            }
        }

        /**
         * center the view on a system of the region map (zoom stays)
         * @param systemId  CCP systemId
         */
        centerOnSystem(systemId){
            let node = this._layout ? this._layout.nodes.get(systemId) : null;
            let view = this._viewBox;
            if(node && view){
                this.setViewBox(node.x - view.w / 2, node.y - view.h / 2, view.w, view.h);
            }
        }

        /**
         * select a system of the region view and center on it (e.g. the current location in the header breadcrumb)
         * @param systemId  CCP systemId
         * @returns {boolean}   false: not in the region view, or the standard map is shown
         */
        focusSystem(systemId){
            if(!this._layout || !this._layout.nodes.has(systemId) || !this.isVisible()){
                return false;
            }
            if(systemId !== this.getActiveSystemId()){
                this.onSystemClick(systemId);
            }
            this.centerOnSystem(systemId);
            return true;
        }

                // view (pan/zoom) --------------------------------------------------------------------------------------------

        /**
         * @param x
         * @param y
         * @param w
         * @param h
         * @param userView  false: set by a resize -> keep the view the user chose (zoom, pan, fit) for the next resize
         */
        setViewBox(x, y, w, h, userView = true){
            this._viewBox = {x, y, w, h};
            if(userView){
                this._userView = {x, y, w, h};
                this.storeView();
            }
            this._svgEl.setAttribute('viewBox', `${x} ${y} ${w} ${h}`);
            this.applyScale();
        }

        /**
         * svg units per screen px (current zoom)
         * @returns {number}
         */
        getUnitsPerPx(){
            let width = this._svgEl.getBoundingClientRect().width;
            return (this._viewBox && width) ? this._viewBox.w / width : 1;
        }

        /**
         * node position, scaled so dots/labels/badges keep their screen size at any zoom
         * @param node
         * @returns {string}
         */
        getNodeTransform(node){
            return `translate(${node.x},${node.y}) scale(${this.getCurrentNodeScale()})`;
        }

        /**
         * current svg units per base px of dots, stubs and icons (see getNodeTransform(), set by applyScale())
         * @returns {number}
         */
        getCurrentNodeScale(){
            return this._nodeScale || this._unitsPerPx || 1;
        }

        /**
         * scale of dots, icons, rings and labels (svg units per "base" px, base: RegionMap.dotRadius)
         * -> dot size follows the distance between systems on screen (zoom), so dots never collide when zoomed out
         *    and grow a bit when zoomed in, within limits
         * @param unitsPerPx    current zoom
         * @returns {number}
         */
        getNodeScale(unitsPerPx){
            let spacingPx = RegionMap.systemSpacing / unitsPerPx;
            let radius = Math.min(RegionMap.dotRadiusMax, Math.max(RegionMap.dotRadiusMin, spacingPx * RegionMap.dotSpacingRatio));
            return unitsPerPx * radius / RegionMap.dotRadius;
        }

        /**
         * zoom changed -> keep node size on screen, show labels only if there is room for them
         */
        applyScale(){
            let k = this.getUnitsPerPx();
            if(k === this._unitsPerPx){
                return;
            }
            this._unitsPerPx = k;
            this._nodeScale = this.getNodeScale(k);
            if(this._layout){
                for(let node of this._layout.nodes.values()){
                    if(node.el){
                        node.el.setAttribute('transform', this.getNodeTransform(node));
                    }
                }
                for(let stubEl of this._whLayerEl.querySelectorAll('.pf-region-map-wh-stub, .pf-region-map-wh-icons')){
                    if(stubEl.pfNode){
                        stubEl.setAttribute('transform', this.getNodeTransform(stubEl.pfNode));
                    }
                }
            }
            // px between neighbouring systems
            this._svgEl.classList.toggle('pf-region-map-labels', RegionMap.systemSpacing / k >= RegionMap.labelMinSpacing);
            // label positions depend on the zoom (labels scale less than distances)
            cancelAnimationFrame(this._placeLabelsFrame);
            this._placeLabelsFrame = requestAnimationFrame(() => {
                this.placeLabels();
            });
            // wormhole stubs and curves were placed for the old zoom (tags keep their screen size): again once it settles
            clearTimeout(this._relayoutTimer);
            this._relayoutTimer = setTimeout(() => {
                if(this.isVisible()){
                    this.drawOverlays();
                }
            }, RegionMap.relayoutDelay);
        }

        /**
         * remember the view (pan/zoom) of this map for the next page load (not while maximized: own zoom)
         */
        storeView(){
            // the first fit (before the stored view is read) is not a choice of the user
            if(!this._sized || this._restoringView){
                return;
            }
            let maximizedClass = MapUtil.config.mapAreaMaximizedClass;
            if(maximizedClass && this._areaEl.classList.contains(maximizedClass)){
                return;
            }
            clearTimeout(this._storeViewTimer);
            this._storeViewTimer = setTimeout(() => {
                if(this._userView){
                    Util.getLocalStore('map').setItem(`${this._mapId}.regionView`, this._userView);
                }
            }, 500);
        }

        /**
         * first real size: show the view stored by the last visit, else fit the whole region
         * -> the stored view is fitted into the current size, centered (like a resize)
         */
        restoreView(){
            this._restoringView = true;
            Util.getLocalStore('map').getItem(this._mapId).then(data => {
                this._restoringView = false;
                let view = data && data.regionView;
                let rect = this._svgEl.getBoundingClientRect();
                if(!this._layout || !rect.width || !rect.height){
                    return;
                }
                if(view && [view.x, view.y, view.w, view.h].every(Number.isFinite) && view.w > 0 && view.h > 0){
                    let ratio = rect.width / rect.height;
                    let w = view.w, h = view.h;
                    if(w / h > ratio){
                        h = w / ratio;
                    }else{
                        w = h * ratio;
                    }
                    this._unitsPerPx = 0;
                    this.setViewBox(view.x + view.w / 2 - w / 2, view.y + view.h / 2 - h / 2, w, h, false);
                    this._userView = view;
                }else{
                    this.fitView();
                }
            }, () => {
                this._restoringView = false;
                this.fitView();
            });
        }

        /**
         * fit whole region into the visible area
         */
        fitView(){
            if(!this._layout){
                return;
            }
            let rect = this._svgEl.getBoundingClientRect();
            let ratio = rect.width && rect.height ? rect.width / rect.height : 2;
            let w = this._layout.width;
            let h = this._layout.height;
            if(w / h < ratio){
                let newW = h * ratio;
                this.setViewBox(-(newW - w) / 2, 0, newW, h);
            }else{
                let newH = w / ratio;
                this.setViewBox(0, -(newH - h) / 2, w, newH);
            }
        }

        /**
         * zoom around a point (client coordinates)
         * @param factor    > 1 zoom out, < 1 zoom in
         * @param clientX
         * @param clientY
         */
        zoom(factor, clientX, clientY){
            if(!this._viewBox){
                return;
            }
            let rect = this._svgEl.getBoundingClientRect();
            let vb = this._viewBox;
            let maxW = Math.max(this._layout.width, this._layout.height) * 3;
            let w = Math.min(Math.max(vb.w * factor, 150), maxW);
            factor = w / vb.w;
            let px = vb.x + (clientX - rect.left) / rect.width * vb.w;
            let py = vb.y + (clientY - rect.top) / rect.height * vb.h;
            this.setViewBox(px - (px - vb.x) * factor, py - (py - vb.y) * factor, vb.w * factor, vb.h * factor);
        }

        /**
         * set observer (tab tools, pan/zoom, click, resize)
         */
        setObserver(){
            // stop like the add/settings tabs: the tab bar's own click handler only knows map tabs
            let onTool = (el, callback) => el.addEventListener('click', e => {
                e.preventDefault();
                e.stopPropagation();
                callback();
            });
            onTool(this._fitEl, () => this.fitView());
            onTool(this._shareEl, () => this.shareRegionReport());
            onTool(this._legendButtonEl, () => {
                let show = this._legendEl.classList.toggle('in');
                this._legendButtonEl.classList.toggle(RegionMap.toolOnClass, show);
            });
            if(this._maximizeEl){
                onTool(this._maximizeEl, () => MapUtil.toggleMapMaximized($(this._areaEl)));
            }
            // dropdowns close on a click anywhere outside their tool (capture: tools and the map stop their clicks)
            this._outsideListener = e => this.closeDropdowns(e.target);
            document.addEventListener('pointerdown', this._outsideListener, {capture: true});
            // maximize/restore (also Esc, Alt+M): tools between tab bar and map
            this._areaObserver = new MutationObserver(() => this.attachTabTools());
            this._areaObserver.observe(this._areaEl, {attributes: true, attributeFilter: ['class']});

            // keep mouse events away from the standard map underneath (drag select, scroll)
            for(let el of [this._wrapperEl, this._floatingToolsEl]){
                el.addEventListener('mousedown', e => e.stopPropagation());
                el.addEventListener('contextmenu', e => e.stopPropagation());
            }

            // switch between region view and the standard map
            onTool(this._toggleEl, () => {
                let standard = this._areaEl.classList.toggle(RegionMap.standardViewClass);
                this._toggleEl.classList.toggle(RegionMap.toolOnClass, standard);
                if(!standard){
                    this.drawOverlays();
                }
            });

            // zoom (mouse wheel)
            this._svgEl.addEventListener('wheel', e => {
                e.preventDefault();
                e.stopPropagation();
                this.zoom(e.deltaY > 0 ? 1.15 : 1 / 1.15, e.clientX, e.clientY);
            }, {passive: false});

            // pan (drag), pinch zoom (two fingers on touch screens)
            let drag = null;
            let pointers = new Set();       // pointers down on the map: a second finger ends the pan (pinch: touch events below)
            this._svgEl.addEventListener('pointerdown', e => {
                if(e.button !== 0 || !this._viewBox){
                    return;
                }
                pointers.add(e.pointerId);
                this._svgEl.setPointerCapture(e.pointerId);
                if(pointers.size === 2){
                    // second finger: pinch instead of pan, no click at the end
                    drag = null;
                    this._lastDragMoved = true;
                    return;
                }
                if(pointers.size === 1){
                    drag = {x: e.clientX, y: e.clientY, vb: Object.assign({}, this._viewBox), moved: false};
                }
            });
            this._svgEl.addEventListener('pointermove', e => {
                if(!drag){
                    return;
                }
                let dx = e.clientX - drag.x;
                let dy = e.clientY - drag.y;
                if(!drag.moved && Math.abs(dx) + Math.abs(dy) < 4){
                    return;
                }
                drag.moved = true;
                this._svgEl.classList.add('dragging');
                let rect = this._svgEl.getBoundingClientRect();
                let scale = drag.vb.w / rect.width;
                this.setViewBox(drag.vb.x - dx * scale, drag.vb.y - dy * scale, drag.vb.w, drag.vb.h);
            });
            let endDrag = e => {
                pointers.delete(e.pointerId);
                if(!drag){
                    return;
                }
                let moved = drag.moved;
                drag = null;
                this._svgEl.classList.remove('dragging');
                if(!moved && e.type === 'pointerup' && e.button === 0){
                    let targetEl = document.elementFromPoint(e.clientX, e.clientY);
                    let nodeEl = targetEl ? targetEl.closest('.pf-region-map-node') : null;
                    if(nodeEl){
                        this.onSystemClick(parseInt(nodeEl.dataset.id));
                    }
                }
                this._lastDragMoved = moved;
            };
            this._svgEl.addEventListener('pointerup', endDrag);

            // pinch zoom (two fingers): touch events, not pointer events. iOS Safari starts its own page zoom on a
            // two finger gesture and cancels the pointers (pointercancel). preventDefault() on the touch events
            // (and Safari's gesture events) keeps the gesture on the map
            let pinch = null;
            let pinchState = touches => {
                let [a, b] = touches;
                return {
                    dist: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) || 1,
                    x: (a.clientX + b.clientX) / 2,
                    y: (a.clientY + b.clientY) / 2
                };
            };
            this._svgEl.addEventListener('touchstart', e => {
                if(e.touches.length === 2 && this._viewBox){
                    e.preventDefault();
                    pinch = pinchState(e.touches);
                    drag = null;
                    this._lastDragMoved = true;
                }
            }, {passive: false});
            this._svgEl.addEventListener('touchmove', e => {
                // one finger: pan (pointer events), never scroll the page
                e.preventDefault();
                if(!pinch || e.touches.length !== 2){
                    return;
                }
                let now = pinchState(e.touches);
                let rect = this._svgEl.getBoundingClientRect();
                let scale = this._viewBox.w / rect.width;
                // follow the midpoint (pan), then zoom around it
                this.setViewBox(this._viewBox.x - (now.x - pinch.x) * scale, this._viewBox.y - (now.y - pinch.y) * scale,
                    this._viewBox.w, this._viewBox.h);
                this.zoom(pinch.dist / now.dist, now.x, now.y);
                pinch = now;
            }, {passive: false});
            let endPinch = e => {
                if(e.touches.length < 2){
                    pinch = null;
                }
            };
            this._svgEl.addEventListener('touchend', endPinch);
            this._svgEl.addEventListener('touchcancel', endPinch);
            for(let type of ['gesturestart', 'gesturechange', 'gestureend']){
                this._svgEl.addEventListener(type, e => e.preventDefault(), {passive: false});
            }
            // wormhole tag -> select its destination, line between two region systems -> one of them. No connection menu
            // on this map: the Scanning module below the map edits the wormholes of the selected system
            this._svgEl.addEventListener('click', e => {
                // pointer capture (pan) -> the click target is the svg, look up what is under the mouse
                let targetEl = document.elementFromPoint(e.clientX, e.clientY);
                let destEl = targetEl ? targetEl.closest('[data-dest-system-id]') : null;
                if(destEl && !this._lastDragMoved){
                    e.stopPropagation();
                    this.onSystemClick(parseInt(destEl.dataset.destSystemId));
                }
            });
            this._svgEl.addEventListener('pointercancel', endDrag);

            // resize (e.g. maximize, height drag): show the same part of the region -> the last view the user chose
            // (zoom, pan, fit) fitted into the new size, centered. Maximize and back returns to the exact same view
            // -> fit the region on the first real size (map tab was hidden while the region loaded)
            this._resizeObserver = new ResizeObserver(() => {
                let rect = this._svgEl.getBoundingClientRect();
                if(!this._layout || !rect.width || !rect.height){
                    return;
                }
                if(this._restoringView){
                    return;
                }
                if(!this._viewBox || !this._sized){
                    this._sized = true;
                    this.restoreView();
                }else{
                    let view = this._userView || this._viewBox;
                    let ratio = rect.width / rect.height;
                    let w = view.w, h = view.h;
                    if(w / h > ratio){
                        h = w / ratio;
                    }else{
                        w = h * ratio;
                    }
                    this._unitsPerPx = 0;
                    this.setViewBox(view.x + view.w / 2 - w / 2, view.y + view.h / 2 - h / 2, w, h, false);
                }
            });
            this._resizeObserver.observe(this._svgEl);
        }

        /**
         * share the interesting wormholes of this region (see getInterest()) as Discord markdown
         * -> touch screens: the share sheet of the device (Discord, messages, ...), else the clipboard
         */
        shareRegionReport(){
            let systems = this._reportSystems || [];
            let regionName = this.regionName || 'Region';
            if(!systems.length){
                Util.showNotify({title: 'Nothing to share', text: `No drifter, frigate or Wolf-Rayet wormholes in ${regionName} (closed and mass critical ones are left out)`, type: 'info'});
                return;
            }
            let text = RegionMap.getRegionReport(regionName, systems);
            let count = systems.reduce((sum, system) => sum + system.rows.length, 0);
            let copy = () => RegionMap.copyReport(text, `${count} wormhole${count === 1 ? '' : 's'} in ${systems.length} system${systems.length === 1 ? '' : 's'}`);

            if(navigator.share && RegionMap.coarsePointer.matches){
                if(text.length > RegionMap.discordMaxLength){
                    RegionMap.notifyLongReport(text);
                }
                // cancelled by the user: AbortError, nothing to do. Other errors: copy instead
                navigator.share({text}).catch(e => {
                    if(!e || e.name !== 'AbortError'){
                        copy();
                    }
                });
                return;
            }
            copy();
        }

        /**
         * copy a report to the clipboard and say so (warning: longer than a Discord message)
         * @param text
         * @param what      "G-5EN2 wormholes", "3 wormholes in 2 systems"
         */
        static copyReport(text, what){
            let fail = () => Util.showNotify({title: 'Copy failed', text: 'Clipboard not available in this browser', type: 'error'});
            if(!navigator.clipboard){
                fail();
                return;
            }
            navigator.clipboard.writeText(text).then(() => {
                if(text.length > RegionMap.discordMaxLength){
                    RegionMap.notifyLongReport(text, 'Copied, but long');
                }else{
                    Util.showNotify({title: 'Copied', text: `${what}, paste them in Discord`, type: 'success'});
                }
            }, fail);
        }

        /**
         * warning: a report longer than one Discord message
         * @param text
         * @param title
         */
        static notifyLongReport(text, title = 'Long report'){
            Util.showNotify({title, text: `${text.length} characters: Discord allows ${RegionMap.discordMaxLength} per message. Split it before posting`, type: 'warning'});
        }

        /**
         * why a wormhole is interesting for the alliance (region report), [] if it is not
         * -> drifter space (C14 to C18, Init.classes.systemSecurity)
         * -> small ships: frigate holes (S), C13 shattered systems (frigates only), Wolf-Rayet (small weapons, armor)
         * @param row       getWormholes() row
         * @returns {string[]}  report tags
         */
        static getInterest(row){
            return RegionMap.getInterestKeys(row).map(key => RegionMap.interestTags[key]);
        }

        /**
         * keys of RegionMap.interestTags / interestIcons that apply to a wormhole
         * @param row       getWormholes() row
         * @returns {string[]}
         */
        static getInterestKeys(row){
            let keys = [];
            if(Util.getSecurityClassForSystem(row.destClass) === 'pf-system-sec-drifter'){
                keys.push('drifter');
            }
            if(row.size === 'S' || row.destClass === 'C13'){
                keys.push('frigate');
            }
            if(row.destEffect === 'wolfRayet'){
                keys.push('wolfRayet');
            }
            return keys;
        }

        /**
         * icons of an interesting ("wanted") wormhole for map tags and rows: "🛸✨", '' if none
         * @param row       getWormholes() row
         * @returns {string}
         */
        static getInterestIcons(row){
            return row ? RegionMap.getInterestKeys(row).map(key => RegionMap.interestIcons[key]).join('') : '';
        }

        /**
         * Discord markdown of a system's wormholes, e.g.
         *   **G-5EN2** wormholes
         *   - `JRW-923` → C3 J130709 T458 · L · statics C2, H · found <t:1795915927:R>
         * one wormhole: "**G-5EN2** · `JRW-923` → C3 J130709 T458 · L · statics C2, H · found <t:1795915927:R>"
         * -> <t:unix:R>: Discord shows a live relative time ("2 hours ago"), no clock time, so the report
         *    stays right later without anyone doing the math
         * @param systemName
         * @param rows      getWormholes() rows
         * @returns {string}
         */
        static getWormholeReport(systemName, rows){
            let lines = rows.map(row => RegionMap.getWormholeReportLineSimple(row));
            // one wormhole: a single line, system name in front instead of a header
            return lines.length === 1 ? `**${systemName}** · ${lines[0].replace(/^- /, '')}` : [`**${systemName}** wormholes`, ...lines].join('\n');
        }

        /**
         * type without what the label already says ("K162 C3" next to "C3 J130709" -> "K162")
         * @param row       getWormholes() row
         * @returns {string}
         */
        static getReportType(row){
            let labelWords = row.label.split(' ');
            return (row.type || '').split(' ').filter(word => word && !labelWords.includes(word)).join(' ');
        }

        /**
         * one wormhole of the system report: "- `JRW-923` → C3 J130709 T458 · L · found <t:..:R>"
         * @param row       getWormholes() row
         * @returns {string}
         */
        static getWormholeReportLineSimple(row){
            let type = RegionMap.getReportType(row);
            let parts = [row.size, (row.destStatics || []).length ? `statics ${row.destStatics.join(', ')}` : '', row.born ? `found <t:${row.born}:R>` : ''].filter(Boolean);
            return `- ${row.name ? `\`${row.name.toUpperCase()}\` → ` : ''}${row.label}` +
                `${type ? ` ${type}` : ''}${parts.length ? ' · ' + parts.join(' · ') : ''}`;
        }

        /**
         * Discord markdown of the open wormholes of a region, a block per system
         *   **Providence** wormholes
         *   **G-5EN2** · 📡 <t:1795915927:R>  (scanned)
         *   - `JRW-923` → ...
         * @param regionName
         * @param systems   [{name, lastScanned, rows}]
         * @returns {string}
         */
        static getRegionReport(regionName, systems){
            let lines = [`**${regionName}** wormholes`];
            for(let system of systems){
                lines.push(`**${system.name}** · ${system.lastScanned ? `📡 <t:${Math.floor(system.lastScanned)}:R>` : '📡 not scanned'}`);
                lines.push(...system.rows.map(row => RegionMap.getWormholeReportLine(row, row.tags)));
            }
            return lines.join('\n');
        }

        /**
         * one wormhole of a report, short: "- `JRW-923` → **C3 J130709** K162 · L · 🟢 stable · ⌛ <4h · found <t:..:R> · closes max <t:..:R>"
         * -> "max": the lifetime is a maximum (mass can collapse it earlier, it may have spawned before it was found),
         *    "~": lifetime of the type unknown, assumed
         * @param row       getWormholes() row
         * @param tags      why it is interesting (region report), see getInterest()
         * @returns {string}
         */
        static getWormholeReportLine(row, tags = []){
            // mass: not marked reduced/critical -> stable (>50%), same as the Scanning module. Jump bridge: no mass
            let mass = row.massKnown === null ? '' : RegionMap.reportMassIcons[row.mass];
            // "frigates only" tag already says the size
            let size = tags.length && row.size === 'S' ? '' : row.size;
            let parts = [...tags, size, mass, row.stageType ? RegionMap.whStages[row.stageType].report : ''];
            if(row.born){
                parts.push(`found <t:${row.born}:R>`);
            }
            if(row.closes){
                parts.push(row.atLeast ? `open until at least <t:${row.closes}:R>` : `closes max ${row.estimated ? '~' : ''}<t:${row.closes}:R>`);
            }else if(row.born && row.stageType !== 'wh_eol3'){
                parts.push('closed?');
            }
            parts = parts.filter(Boolean);
            let type = RegionMap.getReportType(row);
            return `- ${row.name ? `\`${row.name.toUpperCase()}\` → ` : ''}**${row.label}**` +
                `${type ? ` ${type}` : ''}${parts.length ? ' · ' + parts.join(' · ') : ''}`;
        }

        /**
         * system element on the standard map
         * @param systemId  CCP systemId
         * @returns {HTMLElement|undefined}
         */
        getSystemElement(systemId){
            let mapEl = this.getMapElement();
            if(!mapEl){
                return;
            }
            return [...mapEl.querySelectorAll(`.${MapUtil.config.systemClass}`)]
                .find(el => $(el).data('systemId') === systemId);
        }

        /**
         * active (selected) system of the standard map, else the one selected in the region view (not on the map)
         * @returns {number}    CCP systemId, 0: none
         */
        getActiveSystemId(){
            let mapEl = this.getMapElement();
            let activeSystemEl = mapEl ? mapEl.querySelector(`.${MapUtil.config.systemActiveClass}`) : null;
            return activeSystemEl ? (parseInt($(activeSystemEl).data('systemId')) || 0) : (this._virtualSystemId || 0);
        }

        /**
         * wormholes of the selected system changed -> listeners of this map (Scanning module)
         * -> listeners are per map, not per instance: they keep working when the region view is rebuilt
         * @param systemWormholes   {systemId, name, rows, pilots, lastScanned, signatures, jove}, null: none selected or not in
         *                          this region, undefined: not drawn yet (region data loading)
         */
        setSystemWormholes(systemWormholes){
            this._systemWormholes = systemWormholes;
            for(let listener of RegionMap.getSystemWormholesListeners(this._mapId)){
                try{
                    listener(systemWormholes);
                }catch(e){
                    console.error(e);
                }
            }
        }

        /**
         * listen to the wormholes of the selected system of a map (called right away with the current ones)
         * @param mapId
         * @param listener  function(systemWormholes), see setSystemWormholes()
         * @returns {function}  removes the listener
         */
        static onSystemWormholes(mapId, listener){
            let listeners = RegionMap.getSystemWormholesListeners(mapId);
            listeners.add(listener);
            let instance = RegionMap.getInstance(mapId);
            listener(instance ? instance._systemWormholes : null);
            return () => listeners.delete(listener);
        }

        /**
         * @param mapId
         * @returns {Set<function>}
         */
        static getSystemWormholesListeners(mapId){
            mapId = parseInt(mapId);
            if(!RegionMap.systemWormholesListeners.has(mapId)){
                RegionMap.systemWormholesListeners.set(mapId, new Set());
            }
            return RegionMap.systemWormholesListeners.get(mapId);
        }

        /**
         * click on a system -> select it, system modules (and its wormholes) show below the map. The selected one
         * stays selected
         * -> on the map: select it there (all modules, e.g. signatures)
         * -> not on the map: read only modules (info, killboard, graphs, route) with system data that is not saved.
         *    Region maps never add systems
         * @param systemId  CCP systemId
         */
        onSystemClick(systemId){
            let mapEl = this.getMapElement();
            if(!mapEl){
                return;
            }
            // click on the selected system: nothing to do
            if(systemId && systemId === this.getActiveSystemId()){
                return;
            }
            let systemEl = this.getSystemElement(systemId);
            if(systemEl){
                this._virtualSystemId = 0;
                MapUtil.showSystemInfo(this._map, $(systemEl));
                this.drawOverlays();
                return;
            }

            this._virtualSystemId = systemId;
            this.drawOverlays();
            RegionMap.getSystemDetails(systemId, this._mapId).then(systemData => {
                if(!systemData || this._virtualSystemId !== systemId){
                    return;
                }
                // deselect systems on the standard map
                for(let el of mapEl.getElementsByClassName(MapUtil.config.systemActiveClass)){
                    el.classList.remove(MapUtil.config.systemActiveClass);
                }
                Util.setCurrentSystemData(this._mapId, systemData);
                MapUtil.getTabContentElementByMapElement($(mapEl)).trigger('pf:renderSystemModules', {
                    mapId: this._mapId,
                    payload: systemData
                });
            });
        }

        // static data (cached for all instances) ------- --------------------------------------------------------------

        /**
         * small svg samples of map elements (legend, features menu)
         * @returns {Object<string, Function>}
         */
        static getIconBuilders(){
            let svgIcon = content => `<svg width="34" height="18" viewBox="-17 -9 34 18">${content}</svg>`;
            let dot = (cls, extra = '') => `<g class="pf-region-map-node ${cls}">` +
                `<circle class="pf-region-map-ring" r="8"/><circle class="pf-region-map-dot" r="5"/>${extra}</g>`;
            // system dot with icons inside, scaled down to fit the legend row
            let iconDot = (cls, icons) => {
                let groupEl = svgEl('g', {class: `pf-region-map-node pf-region-map-sec-0 ${cls}`, transform: 'scale(0.55)'});
                groupEl.innerHTML = `<circle class="pf-region-map-dot" r="${RegionMap.dotRadius}"/>` + (icons === 'wh' ? RegionMap.getIconsSvg() : '');
                return groupEl.outerHTML;
            };
            let line = (cls, tag = 'line') => tag === 'line' ?
                `<line x1="-15" y1="0" x2="15" y2="0" class="${cls}"/>` :
                `<path d="M-15,4 Q0,-8 15,4" class="${cls}"/>`;
            let badge = (count, docked = false) => RegionMap.getCountBadgeSvg(count, docked ? -3 : 3, -5, 0.6, docked);
            // system dot with a frame around it (taller than the other samples)
            let framed = (name, content, scale) => `<svg width="34" height="34" viewBox="-17 -17 34 34">` +
                `<g class="pf-region-map-node pf-region-map-sec-0 pf-region-map-node-${name}" transform="scale(${scale})">` +
                `<circle class="pf-region-map-dot" r="${RegionMap.dotRadius}"/><g class="pf-region-map-${name}">${content}</g></g></svg>`;
            // the map dot and frame at 0.75 (a taller row: smaller, the vortex and the eye would be blobs)
            let jove = () => framed('jove', RegionMap.getJoveSvg(), 0.75);
            let kill = () => framed('kill', RegionMap.getKillSvg(), 0.65);
            return {svgIcon, dot, iconDot, line, badge, jove, kill};
        }

        /**
         * legend panel: what colors, rings, badges and line styles mean
         * @returns {HTMLDivElement}
         */
        static newLegendElement(){
            let legendEl = Object.assign(document.createElement('div'), {className: 'pf-region-map-legend pf-region-map-dropdown'});
            let {svgIcon, dot, iconDot, line, badge, jove, kill} = RegionMap.getIconBuilders();
            let rows = [
                // systems
                ['Security', svgIcon([10, 5, 4, 1, 0].map((level, i) =>
                    `<circle cx="${-14 + i * 7}" cy="0" r="3" class="pf-region-map-sec-${level}" fill="currentColor"/>`).join('')),
                    'system color: 1.0 … 0.5 highsec, 0.4 … 0.1 lowsec, nullsec'],
                ['Selected', svgIcon(dot('pf-region-map-sec-0 pf-region-map-node-active')), 'white pulsing ring: selected system (its details are below the map)'],
                ['Pilots', svgIcon(dot('pf-region-map-sec-0', badge(2))), 'blue pill with a person, top right: pilots with access to this map flying in that system'],
                ['Docked', svgIcon(dot('pf-region-map-sec-0', badge(2, true))), 'grey pill with a house, top left: pilots docked in a station or structure there'],
                ['Jove', jove(),
                    'round frame with a vortex and an eye on top: Jove Observatory, Drifter wormholes can spawn here'],
                ['Kills', kill(),
                    `red spiked ring: a player lost a ship, pod or structure here in the last ${RegionMap.killMaxAge / 60} min (zKillboard, ` +
                    'this region only). No ring does not mean safe'],
                ['You', svgIcon(dot('pf-region-map-sec-0 pf-region-map-node-current', badge(3))), 'you are there: green rings go out from your pilots count, green outline around it, name in green'],
                // scans
                ['Scanned', svgIcon(iconDot('pf-region-map-scan-fresh', 'scan')), `bright: signatures pasted in the last ${RegionMap.scanFreshAge / 3600}h`],
                ['', svgIcon(iconDot('pf-region-map-scan-aging', 'scan')), `slightly dimmed: scanned in the last ${RegionMap.scanRecentAge / 3600}h`],
                ['', svgIcon(iconDot('pf-region-map-scan-old', 'scan')), `dark: scanned in the last ${RegionMap.scanStaleAge / 3600}h`],
                ['', svgIcon(iconDot('pf-region-map-scan-never', 'scan')), `muted (washed out): not scanned in ${RegionMap.scanStaleAge / 3600}h or never (the Scanning module shows the age)`],
                // wormholes: icon in the dot, glow, card rows and lines share the color
                ['Wormholes', svgIcon(iconDot('pf-region-map-node-wh pf-region-map-wh-normal', 'wh')),
                    'wormholes here (icon and glow: most urgent wormhole, red if one has under 4h left)'],
                ['', svgIcon('<g class="pf-region-map-wh pf-region-map-wh-wh pf-region-map-whstate-normal pf-region-map-wh-stub"><line x1="-12" y1="6" x2="4" y2="-4"/><circle cx="4" cy="-4" r="3"/></g>'),
                    'leaving the region: the tag (where it leads · size) is a wormhole, plain names are systems. Tap it (or a line) to select a system: the Scanning module edits its wormholes. ' +
                    'Second line: the statics of that system, then shattered and its effect (colors as on the standard map)'],
                ['', svgIcon(RegionMap.newWormholeCountPip(3, 'pf-region-map-wh-tag').outerHTML),
                    'pip on a tag: other wormholes known inside that system and probably still open (not the one you come through)'],
                ['', `<span class="pf-region-map-legend-size">${Object.values(RegionMap.interestIcons).join(' ')}</span>`,
                    'wanted wormholes (tags and lines): 🛸 drifter space, 🔹 frigates only (S holes and C13), ✨ Wolf-Rayet. The share button lists them'],
                ['', '<span class="pf-region-map-legend-size">&gt;1d &lt;1d &lt;4h &lt;1h</span>', 'lifetime seen in game (show info): at least 1 day, under 1 day, 4 hours, 1 hour left. ' +
                    'Counted from when it was set (>1d: at least 24h from then, ≥ before the time), so set it again when it changes'],
                ['', '<span class="pf-region-map-legend-size">S M L XL</span>', 'size: largest ships that fit (small, medium, large, capitals)'],
                ...[['normal', 'mass stable'],
                    ['reduced', 'mass reduced'],
                    ['critical', 'mass critical'],
                    ['closing', `almost closed: under ${RegionMap.whClosingTime / 3600}h left, or marked <1h or 0h, whatever the mass`],
                    ['gone', `probably closed (older than its lifetime): no line, system icon for ${RegionMap.whGoneTime / 3600}h, Scanning module`]
                ].map(([state, text]) => ['',
                    svgIcon(line(`pf-region-map-wh pf-region-map-wh-wh pf-region-map-whstate-${state}`, 'path')), `${text} (line color)`]),
                ['', '', 'tag border and fill: time left. Green, yellow (a third of the lifetime used), orange (two thirds), red (under 4h), grey (unknown)'],
                ['Site view', RegionMap.getLegendSiteCard(), `the view button (left): cards with the valuable sites of the chosen group instead of wormholes, a line to their system. Gold: the best ones (Phased Field, A0, Fleet Staging, relic sites, Mykoserocin, C320/C540, ...), white: also worth it. The time since the last change or scan and its bar go from green to orange, hidden after ${RegionMap.siteMaxAge / 86400} days`, true],
                // stargates
                ['Stargates', svgIcon(line('pf-region-map-link pf-region-map-sec-0')), 'stargate in the constellation'],
                ['', svgIcon(line('pf-region-map-link pf-region-map-link-constellation pf-region-map-sec-0')), 'to another constellation or region'],
                ['', svgIcon(line('pf-region-map-wh pf-region-map-wh-jumpbridge', 'path')), 'dashed green: jump bridge']
            ];
            // wide rows: icon (e.g. a sample card) above its text -> keeps the icon column narrow
            legendEl.innerHTML = '<table>' + rows.map(([title, icon, text, wide]) => wide ?
                `<tr><th>${title}</th><td colspan="2">${icon}<div>${text}</div></td></tr>` :
                `<tr><th>${title}</th><td>${icon}</td><td>${text}</td></tr>`).join('') + '</table>' +
                '<div class="pf-region-map-legend-hint">' +
                'Tap a system for its details and wormholes (below the map), tap a wormhole tag or line to select that system (size, time, mass, scope, detach: Scanning module). ' +
                'Add where a wormhole leads with the + in the signature "Leads to" field. ' +
                'Scroll or pinch to zoom, drag to pan, drag the bottom right corner to change the map height.</div>';
            return legendEl;
        }

        /**
         * system data for the system modules (system not on the map, not saved)
         * @param systemId  CCP systemId
         * @param mapId
         * @returns {Promise<Object|null>}
         */
        static getSystemDetails(systemId, mapId){
            return Util.request('GET', 'Region', [], {systemDetails: systemId, mapId: mapId})
                .then(payload => (payload.data && payload.data.virtual) ? payload.data : null)
                .catch(() => null);
        }

        /**
         * @returns {Promise<Array>}
         */
        static getRegions(){
            if(!RegionMap._regionsPromise){
                RegionMap._regionsPromise = Util.request('GET', 'Region')
                    .then(payload => payload.data.regions || [])
                    .catch(() => {
                        RegionMap._regionsPromise = null;
                        return [];
                    });
            }
            return RegionMap._regionsPromise;
        }

        /**
         * @param regionId
         * @param systemId
         * @returns {Promise<Object|null>}
         */
        static getRegionData(regionId = 0, systemId = 0, extraIds = []){
            let cache = RegionMap._regionCache;
            let cacheKey = id => extraIds.length ? `${id}:${extraIds.join(',')}` : id;
            if(regionId && cache.has(cacheKey(regionId))){
                return Promise.resolve(cache.get(cacheKey(regionId)));
            }
            if(!regionId && systemId){
                for(let regionData of cache.values()){
                    if(regionData.systems.some(system => system.id === systemId && !system.border && !system.extra)){
                        return Promise.resolve(regionData);
                    }
                }
            }
            let query = regionId ? (extraIds.length ? {extraIds: extraIds.join(',')} : {}) : {systemId: systemId};
            return Util.request('GET', 'Region', regionId, query)
                .then(payload => {
                    let regionData = payload.data;
                    if(regionData && regionData.id){
                        // one extras combination per region (the map's systems change over time)
                        for(let key of [...cache.keys()]){
                            if(String(key).startsWith(`${regionData.id}:`)){
                                cache.delete(key);
                            }
                        }
                        cache.set(cacheKey(regionData.id), regionData);
                        return regionData;
                    }
                    return null;
                })
                .catch(() => null);
        }
    };

    RegionMap.shipCategoryId = 6;                                   // EVE category of ships
    RegionMap.hullGroups = {                                        // hull class (bracket name) => ship groupIds (EVE SDE)
        capsule: [29],
        shuttle: [31],
        rookie: [237, 2001],
        frigate: [25, 324, 830, 831, 834, 893, 1022, 1527, 5087],
        miningfrigate: [1283],
        destroyer: [420, 541, 1305, 1534],
        cruiser: [26, 358, 832, 833, 894, 906, 963, 1972],
        battlecruiser: [419, 540, 1201],
        battleship: [27, 381, 898, 900],
        carrier: [547, 5120],
        dreadnought: [485, 4594],
        forceauxiliary: [1538],
        supercarrier: [659],
        titan: [30],
        freighter: [513, 902],
        industrial: [28, 380, 1202],
        industrialcommand: [883, 941, 4902],
        miningbarge: [463, 543]
    };
    RegionMap.shapes = {                                          // in-game overview brackets (16x16 pixels, traced from the EVE client)
        capsule: 'M7,5h2v1h-2zM6,6h1v1h-1zM9,6h1v1h-1zM5,7h1v1h-1zM10,7h1v1h-1zM5,8h1v1h-1zM10,8h1v1h-1zM5,9h1v1h-1zM7,9h2v1h-2zM10,9h1v1h-1zM6,10h1v1h-1zM9,10h1v1h-1z',
        shuttle: 'M7,5h2v1h-2zM6,6h1v1h-1zM9,6h1v1h-1zM5,7h1v1h-1zM10,7h1v1h-1zM2,8h3v1h-3zM11,8h3v1h-3z',
        rookie: 'M7,6h2v1h-2zM6,7h1v1h-1zM9,7h1v1h-1zM5,8h1v1h-1zM10,8h1v1h-1z',
        frigate: 'M7,4h2v1h-2zM6,5h1v1h-1zM9,5h1v1h-1zM5,6h1v1h-1zM10,6h1v1h-1zM4,7h1v1h-1zM11,7h1v1h-1zM3,8h10v1h-10z',
        miningfrigate: 'M5,5h6v1h-6zM4,6h1v1h-1zM11,6h1v1h-1zM4,7h1v1h-1zM11,7h1v1h-1zM4,8h1v1h-1zM11,8h1v1h-1zM4,9h8v1h-8z',
        destroyer: 'M7,4h2v1h-2zM6,5h1v1h-1zM9,5h1v1h-1zM5,6h1v1h-1zM10,6h1v1h-1zM4,7h1v1h-1zM11,7h1v1h-1zM3,8h10v1h-10zM3,10h10v1h-10z',
        cruiser: 'M7,3h2v1h-2zM6,4h1v1h-1zM9,4h1v1h-1zM5,5h1v1h-1zM10,5h1v1h-1zM4,6h1v1h-1zM11,6h1v1h-1zM3,7h1v1h-1zM12,7h1v1h-1zM3,8h1v1h-1zM12,8h1v1h-1zM3,9h1v1h-1zM12,9h1v1h-1zM3,10h1v1h-1zM12,10h1v1h-1zM3,11h10v1h-10z',
        battlecruiser: 'M7,3h2v1h-2zM6,4h1v1h-1zM9,4h1v1h-1zM5,5h1v1h-1zM10,5h1v1h-1zM4,6h1v1h-1zM11,6h1v1h-1zM3,7h1v1h-1zM12,7h1v1h-1zM3,8h1v1h-1zM12,8h1v1h-1zM3,9h1v1h-1zM12,9h1v1h-1zM3,10h1v1h-1zM12,10h1v1h-1zM3,11h10v1h-10zM3,13h10v1h-10z',
        battleship: 'M7,2h2v1h-2zM6,3h1v1h-1zM9,3h1v1h-1zM5,4h1v1h-1zM10,4h1v1h-1zM4,5h1v1h-1zM11,5h1v1h-1zM3,6h1v1h-1zM12,6h1v1h-1zM3,7h1v1h-1zM12,7h1v1h-1zM3,8h1v1h-1zM12,8h1v1h-1zM3,9h1v1h-1zM7,9h2v1h-2zM12,9h1v1h-1zM3,10h1v1h-1zM6,10h1v1h-1zM9,10h1v1h-1zM12,10h1v1h-1zM3,11h1v1h-1zM5,11h1v1h-1zM10,11h1v1h-1zM12,11h1v1h-1zM3,12h2v1h-2zM11,12h2v1h-2zM3,13h1v1h-1zM12,13h1v1h-1z',
        carrier: 'M7,1h2v1h-2zM6,2h1v1h-1zM9,2h1v1h-1zM5,3h1v1h-1zM10,3h1v1h-1zM4,4h1v1h-1zM11,4h1v1h-1zM3,5h1v1h-1zM12,5h1v1h-1zM2,6h1v1h-1zM13,6h1v1h-1zM2,7h1v1h-1zM13,7h1v1h-1zM2,8h1v1h-1zM13,8h1v1h-1zM3,9h1v1h-1zM12,9h1v1h-1zM4,10h1v1h-1zM11,10h1v1h-1zM5,11h1v1h-1zM10,11h1v1h-1zM6,12h1v1h-1zM9,12h1v1h-1zM7,13h2v1h-2z',
        dreadnought: 'M7,2h2v1h-2zM6,3h1v1h-1zM9,3h1v1h-1zM5,4h1v1h-1zM10,4h1v1h-1zM4,5h1v1h-1zM11,5h1v1h-1zM3,6h1v1h-1zM12,6h1v1h-1zM2,7h1v1h-1zM13,7h1v1h-1zM1,8h1v1h-1zM14,8h1v1h-1zM1,9h1v1h-1zM14,9h1v1h-1zM1,10h1v1h-1zM14,10h1v1h-1zM1,11h5v1h-5zM10,11h5v1h-5zM6,12h1v1h-1zM9,12h1v1h-1zM7,13h2v1h-2z',
        forceauxiliary: 'M5,1h6v1h-6zM4,2h1v1h-1zM11,2h1v1h-1zM3,3h1v1h-1zM12,3h1v1h-1zM2,4h1v1h-1zM13,4h1v1h-1zM3,5h1v1h-1zM12,5h1v1h-1zM4,6h1v1h-1zM11,6h1v1h-1zM5,7h1v1h-1zM10,7h1v1h-1zM4,8h1v1h-1zM11,8h1v1h-1zM3,9h1v1h-1zM12,9h1v1h-1zM2,10h1v1h-1zM13,10h1v1h-1zM3,11h1v1h-1zM12,11h1v1h-1zM4,12h1v1h-1zM11,12h1v1h-1zM5,13h6v1h-6z',
        supercarrier: 'M7,1h2v1h-2zM6,2h1v1h-1zM9,2h1v1h-1zM5,3h1v1h-1zM10,3h1v1h-1zM4,4h1v1h-1zM11,4h1v1h-1zM3,5h1v1h-1zM12,5h1v1h-1zM2,6h1v1h-1zM13,6h1v1h-1zM3,7h1v1h-1zM12,7h1v1h-1zM4,8h1v1h-1zM11,8h1v1h-1zM2,9h1v1h-1zM5,9h1v1h-1zM10,9h1v1h-1zM13,9h1v1h-1zM3,10h1v1h-1zM6,10h1v1h-1zM9,10h1v1h-1zM12,10h1v1h-1zM4,11h1v1h-1zM7,11h2v1h-2zM11,11h1v1h-1zM5,12h1v1h-1zM10,12h1v1h-1zM6,13h1v1h-1zM9,13h1v1h-1zM7,14h2v1h-2z',
        titan: 'M7,1h2v1h-2zM6,2h1v1h-1zM9,2h1v1h-1zM5,3h1v1h-1zM10,3h1v1h-1zM4,4h1v1h-1zM7,4h2v1h-2zM11,4h1v1h-1zM3,5h1v1h-1zM6,5h1v1h-1zM9,5h1v1h-1zM12,5h1v1h-1zM3,6h1v1h-1zM5,6h1v1h-1zM10,6h1v1h-1zM12,6h1v1h-1zM3,7h2v1h-2zM7,7h2v1h-2zM11,7h2v1h-2zM3,8h1v1h-1zM6,8h1v1h-1zM9,8h1v1h-1zM12,8h1v1h-1zM5,9h1v1h-1zM10,9h1v1h-1zM4,10h1v1h-1zM7,10h2v1h-2zM11,10h1v1h-1zM3,11h1v1h-1zM6,11h1v1h-1zM9,11h1v1h-1zM12,11h1v1h-1zM3,12h1v1h-1zM5,12h1v1h-1zM10,12h1v1h-1zM12,12h1v1h-1zM3,13h2v1h-2zM11,13h2v1h-2zM3,14h1v1h-1zM12,14h1v1h-1z',
        freighter: 'M4,1h8v1h-8zM3,2h1v1h-1zM12,2h1v1h-1zM2,3h1v1h-1zM13,3h1v1h-1zM2,4h1v1h-1zM13,4h1v1h-1zM2,5h1v1h-1zM13,5h1v1h-1zM2,6h1v1h-1zM13,6h1v1h-1zM2,7h1v1h-1zM4,7h8v1h-8zM13,7h1v1h-1zM2,8h2v1h-2zM12,8h2v1h-2zM2,9h1v1h-1zM5,9h6v1h-6zM13,9h1v1h-1zM4,10h1v1h-1zM11,10h1v1h-1zM3,11h1v1h-1zM12,11h1v1h-1zM4,12h1v1h-1zM11,12h1v1h-1zM5,13h6v1h-6z',
        industrial: 'M5,4h6v1h-6zM4,5h1v1h-1zM11,5h1v1h-1zM3,6h1v1h-1zM12,6h1v1h-1zM3,7h1v1h-1zM12,7h1v1h-1zM3,8h1v1h-1zM12,8h1v1h-1zM3,9h1v1h-1zM12,9h1v1h-1zM3,10h10v1h-10zM3,12h10v1h-10z',
        industrialcommand: 'M4,3h8v1h-8zM3,4h1v1h-1zM12,4h1v1h-1zM2,5h1v1h-1zM13,5h1v1h-1zM2,6h1v1h-1zM13,6h1v1h-1zM2,7h1v1h-1zM13,7h1v1h-1zM2,8h1v1h-1zM13,8h1v1h-1zM2,9h1v1h-1zM5,9h6v1h-6zM13,9h1v1h-1zM2,10h1v1h-1zM4,10h1v1h-1zM11,10h1v1h-1zM13,10h1v1h-1zM2,11h2v1h-2zM12,11h2v1h-2zM2,12h1v1h-1zM13,12h1v1h-1z',
        miningbarge: 'M5,4h6v1h-6zM4,5h1v1h-1zM11,5h1v1h-1zM3,6h1v1h-1zM12,6h1v1h-1zM3,7h1v1h-1zM12,7h1v1h-1zM3,8h1v1h-1zM12,8h1v1h-1zM3,9h1v1h-1zM12,9h1v1h-1zM3,10h10v1h-10z',
        unknown: 'M7,7h2v2h-2z',
        station: 'M2,2h12v1h-12zM2,3h1v1h-1zM13,3h1v1h-1zM2,4h1v1h-1zM13,4h1v1h-1zM2,5h1v1h-1zM13,5h1v1h-1zM2,6h1v1h-1zM13,6h1v1h-1zM2,7h1v1h-1zM13,7h1v1h-1zM2,8h1v1h-1zM13,8h1v1h-1zM2,9h1v1h-1zM13,9h1v1h-1zM2,10h1v1h-1zM13,10h1v1h-1zM2,11h1v1h-1zM13,11h1v1h-1zM2,12h1v1h-1zM13,12h1v1h-1zM2,13h12v1h-12z',
        citadelM: 'M7,4h2v1h-2zM7,5h2v1h-2zM7,6h2v1h-2zM4,7h8v1h-8zM4,8h1v1h-1zM11,8h1v1h-1zM4,9h1v1h-1zM11,9h1v1h-1zM4,10h1v1h-1zM11,10h1v1h-1zM4,11h8v1h-8z',
        citadelL: 'M5,3h6v1h-6zM5,4h1v1h-1zM10,4h1v1h-1zM5,5h1v1h-1zM10,5h1v1h-1zM2,6h4v1h-4zM10,6h4v1h-4zM2,7h1v1h-1zM13,7h1v1h-1zM2,8h1v1h-1zM13,8h1v1h-1zM2,9h1v1h-1zM13,9h1v1h-1zM2,10h1v1h-1zM13,10h1v1h-1zM2,11h1v1h-1zM13,11h1v1h-1zM2,12h12v1h-12z',
        citadelXL: 'M1,2h6v1h-6zM9,2h6v1h-6zM1,3h1v1h-1zM6,3h1v1h-1zM9,3h1v1h-1zM14,3h1v1h-1zM1,4h1v1h-1zM6,4h1v1h-1zM9,4h1v1h-1zM14,4h1v1h-1zM1,5h1v1h-1zM6,5h1v1h-1zM9,5h1v1h-1zM14,5h1v1h-1zM1,6h1v1h-1zM6,6h1v1h-1zM9,6h1v1h-1zM14,6h1v1h-1zM1,7h1v1h-1zM6,7h4v1h-4zM14,7h1v1h-1zM1,8h1v1h-1zM14,8h1v1h-1zM1,9h1v1h-1zM14,9h1v1h-1zM1,10h1v1h-1zM14,10h1v1h-1zM1,11h1v1h-1zM14,11h1v1h-1zM1,12h1v1h-1zM14,12h1v1h-1zM1,13h14v1h-14z',
        engineeringM: 'M7,2h2v1h-2zM7,3h2v1h-2zM4,4h8v1h-8zM4,5h1v1h-1zM11,5h1v1h-1zM4,6h1v1h-1zM11,6h1v1h-1zM4,7h1v1h-1zM11,7h1v1h-1zM4,8h1v1h-1zM11,8h1v1h-1zM4,9h1v1h-1zM11,9h1v1h-1zM4,10h8v1h-8zM7,11h2v1h-2zM7,12h2v1h-2z',
        engineeringL: 'M7,2h2v1h-2zM3,3h2v1h-2zM7,3h2v1h-2zM11,3h2v1h-2zM3,4h10v1h-10zM3,5h1v1h-1zM12,5h1v1h-1zM3,6h1v1h-1zM12,6h1v1h-1zM3,7h1v1h-1zM12,7h1v1h-1zM3,8h1v1h-1zM12,8h1v1h-1zM3,9h1v1h-1zM12,9h1v1h-1zM3,10h10v1h-10zM3,11h2v1h-2zM7,11h2v1h-2zM11,11h2v1h-2zM7,12h2v1h-2z',
        engineeringXL: 'M5,1h2v1h-2zM9,1h2v1h-2zM5,2h2v1h-2zM9,2h2v1h-2zM1,3h2v1h-2zM5,3h2v1h-2zM9,3h2v1h-2zM13,3h2v1h-2zM1,4h14v1h-14zM1,5h1v1h-1zM14,5h1v1h-1zM1,6h1v1h-1zM14,6h1v1h-1zM1,7h1v1h-1zM14,7h1v1h-1zM1,8h1v1h-1zM14,8h1v1h-1zM1,9h1v1h-1zM14,9h1v1h-1zM1,10h1v1h-1zM14,10h1v1h-1zM1,11h14v1h-14zM1,12h2v1h-2zM5,12h2v1h-2zM9,12h2v1h-2zM13,12h2v1h-2zM5,13h2v1h-2zM9,13h2v1h-2zM5,14h2v1h-2zM9,14h2v1h-2z',
        refineryM: 'M3,4h10v1h-10zM3,5h1v1h-1zM12,5h1v1h-1zM3,6h1v1h-1zM7,6h2v1h-2zM12,6h1v1h-1zM3,7h1v1h-1zM7,7h2v1h-2zM12,7h1v1h-1zM3,8h1v1h-1zM7,8h2v1h-2zM12,8h1v1h-1zM3,9h3v1h-3zM7,9h2v1h-2zM10,9h3v1h-3zM7,10h2v1h-2zM7,11h2v1h-2z',
        refineryL: 'M1,2h14v1h-14zM1,3h1v1h-1zM14,3h1v1h-1zM1,4h1v1h-1zM7,4h2v1h-2zM14,4h1v1h-1zM1,5h1v1h-1zM7,5h2v1h-2zM14,5h1v1h-1zM1,6h1v1h-1zM7,6h2v1h-2zM14,6h1v1h-1zM1,7h3v1h-3zM7,7h2v1h-2zM12,7h3v1h-3zM3,8h1v1h-1zM7,8h2v1h-2zM12,8h1v1h-1zM3,9h1v1h-1zM7,9h2v1h-2zM12,9h1v1h-1zM3,10h3v1h-3zM7,10h2v1h-2zM10,10h3v1h-3zM7,11h2v1h-2zM7,12h2v1h-2z'
    };
    RegionMap.structureTypes = {                                  // Upwell structure kind => structure typeIds
        citadelM: [35832],
        citadelL: [35833, 47512, 47513, 47514, 47515, 47516],
        citadelXL: [35834, 40340],
        engineeringM: [35825],
        engineeringL: [35826],
        engineeringXL: [35827],
        refineryM: [35835],
        refineryL: [35836]
    };
    RegionMap.maximizeIconPath = 'M9.5 6.5 14 2M9 2h5v5M6.5 9.5 2 14M2 9v5h5';      // maximize tool: arrows out to two corners
    RegionMap.restoreIconPath = 'M14 2 9.5 6.5M9 2.5V7h4.5M2 14l4.5-4.5M2.5 9H7v4.5';  // ... maximized: arrows in to the center
    RegionMap.systemSpacing = 70;                                   // px between neighbouring systems
    RegionMap.dotRadius = 14;                                       // base dot radius (drawing units), scaled by getNodeScale()
    RegionMap.badgeHeight = 14;                                     // pilots badges, dot units
    RegionMap.badgePosition = {x: RegionMap.dotRadius - 5, y: -RegionMap.dotRadius - 1};   // inner end of the pill, mirrored when docked
    RegionMap.joveRadius = RegionMap.dotRadius + 3;                 // Jove Observatory frame ring: the dot obstacle of names and stubs, inside the selected ring (+4)
    RegionMap.joveEye = {w: 4.2, h: 3.6};                           // eye on top of the frame: half width, lens height
    RegionMap.killWideRadius = RegionMap.joveRadius + 3.5;         // kill frame ring around the Jove frame or the selected ring
    RegionMap.killMaxAge = 10 * 60;                                 // s: kill frame only for newer kills
    RegionMap.killRefreshInterval = 60 * 1000;                      // ms between kill requests
    RegionMap.killRetryInterval = 15 * 1000;                        // ... while the server data is incomplete
    RegionMap._killCache = null;                                    // {time, maxAge, last, promise}, see getRecentKills()
    RegionMap._feedKills = new Map();                               // killmail Id => {systemId, time}, see addFeedKills()
    RegionMap.labelMinSpacing = 60;                                 // screen px between systems to show labels
    RegionMap.scanFreshAge = 4 * 3600;                              // s since the last scan: older -> slightly dimmed dot
    RegionMap.scanRecentAge = 12 * 3600;                            // s since the last scan: older -> dark dot
    RegionMap.scanStaleAge = 24 * 3600;                             // s since the last scan: older (or never) -> muted dot
    RegionMap.scanLevels = ['fresh', 'aging', 'old', 'never'];
    RegionMap.siteMaxAge = 3 * 86400;                               // s: sites not seen for longer are hidden
    RegionMap.wormholeViewIcon = 'fa-dot-circle';
    RegionMap.featuresToolClass = 'pf-region-map-featurestool';
    RegionMap.features = [                                          // can be hidden with the features tool, default: shown
        {key: 'kills', label: 'Recent kill frames', icon: ({kill}) => kill()},
        {key: 'jove', label: 'Jove Observatory frames', icon: ({jove}) => jove()},
        {key: 'pilots', label: 'Pilot counts outside your system',
            icon: ({svgIcon, dot, badge}) => svgIcon(dot('pf-region-map-sec-0', badge(2)))},
        {key: 'scanAge', label: 'Scan age dimming',     // bright and muted dot
            icon: ({svgIcon, iconDot}) => svgIcon(['fresh', 'never'].map((level, i) =>
                `<g transform="translate(${i * 16 - 8},0)">${iconDot(`pf-region-map-scan-${level}`)}</g>`).join(''))},
        {key: 'systemInfo', label: 'Statics and effects on tags',
            icon: ({svgIcon}) => svgIcon('<text y="3" text-anchor="middle" font-size="9">' +
                '<tspan fill="#d9534f">C5</tspan><tspan fill="#adadad"> · </tspan><tspan fill="#428bca">PU</tspan></text>')},
        {key: 'whCount', label: 'Wormhole counts on tags',
            icon: ({svgIcon}) => svgIcon(RegionMap.newWormholeCountPip(3, 'pf-region-map-wh-tag').outerHTML)},
        {key: 'timeLeft', label: 'Time left on tags',     // tag with its fill
            icon: ({svgIcon}) => svgIcon('<rect x="-15" y="-6" width="30" height="12" rx="4" fill="#5cb85c" fill-opacity="0.15"/>' +
                '<rect x="-15" y="-6" width="19" height="12" rx="4" fill="#5cb85c" fill-opacity="0.5"/>' +
                '<rect x="-15" y="-6" width="30" height="12" rx="4" fill="none" stroke="#adadad"/>')},
        {key: 'jumpBridges', label: 'Jump bridges',
            icon: ({svgIcon, line}) => svgIcon(line('pf-region-map-wh pf-region-map-wh-jumpbridge', 'path'))},
        {key: 'eveScout', label: 'Thera and Turnur (EVE-Scout)',
            icon: ({svgIcon, line}) => svgIcon(line('pf-region-map-wh pf-region-map-wh-wh pf-region-map-whstate-normal', 'path'))},
        ...[
            ['whGreen', 'Green wormholes (the rest)', 'normal'],
            ['whYellow', 'Yellow wormholes (reduced mass or time)', 'reduced'],
            ['whRed', 'Red wormholes (critical mass or under 4h)', 'critical'],
            ['whGrey', 'Grey wormholes (probably closed)', 'gone']
        ].map(([key, label, state]) => ({key, label,
            icon: ({svgIcon, iconDot}) => svgIcon(iconDot(`pf-region-map-node-wh pf-region-map-wh-${state}`, 'wh'))}))
    ];
    RegionMap.siteGroups = [                                        // site view options, ids: signature groupId
        {key: 'ore', label: 'Ore', icon: 'fa-gem', ids: [6]},
        {key: 'combat', label: 'Combat', icon: 'fa-crosshairs', ids: [1]},
        {key: 'relic', label: 'Relic', icon: 'fa-landmark', ids: [2]},
        {key: 'data', label: 'Data', icon: 'fa-database', ids: [3, 7]},
        {key: 'gas', label: 'Gas', icon: 'fa-cloud', ids: [4]}
    ];
    RegionMap.siteShapes = {                                        // card row icons, ~9px around 0,0
        diamond: 'M0,-4.5 L4.5,0 L0,4.5 L-4.5,0 Z',
        hexagon: 'M0,-4.5 L4,-2.25 V2.25 L0,4.5 L-4,2.25 V-2.25 Z',
        triangle: 'M0,-4.5 L4.5,3.8 H-4.5 Z',
        square: 'M-3.8,-3.8 H3.8 V3.8 H-3.8 Z',
        circle: 'M-4.2,0 a4.2,4.2 0 1,0 8.4,0 a4.2,4.2 0 1,0 -8.4,0 Z',
        cloud: 'M-3,3.5 a2.5,2.5 0 0,1 -0.3,-5 a3.5,3.5 0 0,1 6.6,0 a2.5,2.5 0 0,1 -0.3,5 Z'
    };
    // sites worth a label, matched in the signature description. top: gold. label: else the matched text
    RegionMap.siteKinds = (() => {
        let kind = (groups, shape, color, top, match, label = '') => ({groups, shape, color, top, match, label});
        let ore = (color, top, match, label, shape = 'diamond') => kind(['ore'], shape, color, top, match, label);
        let combat = (top, match, label) => kind(['combat'], 'triangle', 'combat', top, match, label);
        return [
            ore('phased', true, /phased\s+(asteroid\s+)?field/i, 'Phased Field'),
            ore('a0', true, /blue a0 rare asteroids/i, 'A0 Rare'),
            ore('kylixium', true, /large kylixium/i, 'L Kylixium'),
            ore('icicle', true, /enriched clear icicle/i, 'Icicle', 'hexagon'),
            ore('frontier', true, /average frontier deposit/i, 'Frontier'),
            ore('mercoxit', false, /enormous mercoxit/i, 'E Mercoxit'),
            combat(true, /fleet staging/i, 'Fleet Staging'),
            combat(true, /provincial hq/i, 'Provincial HQ'),
            combat(true, /war supply complex/i, 'War Supply'),
            combat(true, /prison camp/i, 'Prison Camp'),
            combat(false, /\bsanctum\b/i, 'Sanctum'),
            combat(false, /\bbase\b/i, 'Base'),
            combat(false, /\bfortress\b/i, 'Fortress'),
            combat(false, /military complex/i, 'Military Complex'),
            combat(false, /\bindependence\b/i, 'Independence'),
            combat(false, /\bradiance\b/i, 'Radiance'),
            combat(false, /\bhierarchy\b/i, 'Hierarchy'),
            kind(['relic'], 'square', 'relic', true, /\b(central|ruined) [a-z' -]+/i),
            kind(['relic', 'data'], 'circle', 'data', true, /\b\w+ sleeper cache/i),
            kind(['data'], 'circle', 'data', true, /covert research facility/i, 'Ghost Site'),
            // Mykoserocin nebulae, then wormhole reservoirs: with Fullerite C320/C540, other fullerites
            kind(['gas'], 'cloud', 'gas', true,
                /\b(sister|helix|wild|blackeye|sunspark|diablo|smoking|ring|calabash|glass|bright|sparking|ghost|eagle|flame|pipe) nebula\b|\b\w+ mykoserocin/i),
            kind(['gas'], 'cloud', 'gas', true, /\b(instrumental|vital) core reservoir/i),
            kind(['gas'], 'cloud', 'gas', false,
                /\b((barren|sizable|token|minor|ordinary) perimeter|(bountiful|vast) frontier) reservoir/i)
        ];
    })();
    RegionMap.interestIcons = {drifter: '🛸', frigate: '🔹', wolfRayet: '✨'};   // map tags and rows
    RegionMap.interestTags = Object.fromEntries(Object.entries({drifter: 'drifter', frigate: 'frigates only', wolfRayet: 'Wolf-Rayet'})
        .map(([key, name]) => [key, `${RegionMap.interestIcons[key]} ${name}`]));    // share report
    RegionMap.reportMassIcons = {stable: '🟢 stable', reduced: '🟡 reduced', critical: '🔴 crit'};
    RegionMap.discordMaxLength = 2000;      // characters per message (without Nitro)
    RegionMap.relayoutDelay = 250;                                  // ms after the last zoom step: wormholes placed again
    RegionMap.stubAngleSteps = 24;                                  // wormhole stub directions tried
    RegionMap.stubLengths = [22, 34, 48, 66, 88];                           // base px past the dot radius tried, short first
    RegionMap.curveBends = [0.2, -0.2, 0.32, -0.32, 0.1, -0.1, 0.45, -0.45];  // wormhole curve bends tried, usual first
    RegionMap.stubNeighbourReach = 2.2;                             // x systemSpacing: systems whose stubs count as neighbours
    RegionMap.stubNeighbourCost = 0.5;                              // cost of pointing the same way as a neighbour's stub
    RegionMap.stubTagNear = 14;                                     // px: tags closer than this are avoided when there is room
    RegionMap.stubAnnealSteps = 600;                                // placeStubs(): tries per stub
    RegionMap.stubAnnealStepsMax = 30000;
    RegionMap.stubTagLine = 11;                                     // px line height of a tag (two lines)
    RegionMap.stubTagGap = 8;                                       // px between the stub end and its label tag
    RegionMap.stubTagPadX = 5;                                      // px tag padding around the label text
    RegionMap.stubTagPadY = 3;                                      // px tag padding above and below the label text
    // lifetime stages seen in game, least to most advanced -> type: time cap from when it was set, timestamp field,
    // button and report text
    RegionMap.instances = new Map();                                // mapId => RegionMap (Scanning module, see getInstance())
    RegionMap.getInstance = mapId => RegionMap.instances.get(parseInt(mapId)) || null;
    RegionMap.systemWormholesListeners = new Map();                 // mapId => Set of listeners, see onSystemWormholes()
    RegionMap.whSizes = [['S', 'wh_jump_mass_s'], ['M', 'wh_jump_mass_m'], ['L', 'wh_jump_mass_l'], ['XL', 'wh_jump_mass_xl']];
    RegionMap.whScopes = [['wh', 'wh'], ['JB', 'jumpbridge'], ['gate', 'stargate']];  // scope buttons
    RegionMap.whMasses = [['stable', 'wh_fresh'], ['reduced', 'wh_reduced'], ['critical', 'wh_critical']];  // mass status buttons
    RegionMap.whStages = {
        wh_young: {time: 24 * 3600, updated: 'decayUpdated', button: '>1d', report: '⏳ >1d', floor: true},     // at least, not at most
        wh_decay: {time: 24 * 3600, updated: 'decayUpdated', button: '<1d', report: '⏳ <1d'},
        wh_eol1: {time: 4 * 3600, updated: 'eolUpdated', button: '<4h', report: '⌛ <4h'},
        wh_eol2: {time: 3600, updated: 'eolUpdated', button: '<1h', report: '⌛ <1h'},
        wh_eol3: {time: 0, updated: 'eolUpdated', button: '0h', report: '⌛ zombie'}
    };
    RegionMap.whEolTime = 4 * 3600;                                 // s left: "end of life" (in-game EOL is the last 4h)
    RegionMap.whClosingTime = 3600;                                 // s left: "almost closed" (color)
    RegionMap.whGoneTime = 4 * 3600;                                // s a probably closed wormhole keeps its system icon
    RegionMap.whDefaultLifetime = 16;                               // h, lifetime if the wormhole type is unknown (K162)
    RegionMap.whClosedTag = 'closed?';                              // tag of a probably closed wormhole
    RegionMap.whStateOrder = ['closing', 'critical', 'reduced', 'normal', 'gone']; // mark color of a system: first state found
    RegionMap.whGlyphPath = 'M-0.8,0 A0.8,0.8 0 0,1 0.8,0 A1.6,1.6 0 0,1 -2.4,0 A2.4,2.4 0 0,1 2.4,0 A3.2,3.2 0 0,1 -4,0';
    RegionMap.coarsePointer = window.matchMedia('(pointer: coarse)'); // touch screen (live: .matches)
    RegionMap.pendingTypesTime = 15000;                             // ms: edits shown before the map data has them
    RegionMap.dotSpacingRatio = 0.2;                                // dot radius / px between neighbouring systems
    RegionMap.dotRadiusMin = 4;                                     // px, zoomed out
    RegionMap.dotRadiusMax = 22;                                    // px, zoomed in
    RegionMap.toolOnClass = 'pf-region-map-tabtool-on';            // tab tool (legend, standard view, pilots) is on
    RegionMap.updateInterval = 3000;                                // ms between redraws of dynamic data
    RegionMap.standardViewClass = 'pf-map-area-region-standard';    // map area class: standard map shown
    RegionMap._regionCache = new Map();
    RegionMap._regionsPromise = null;
    RegionMap._eveScoutCache = null;                                // {time, last, promise}, see getEveScoutConnections()
    RegionMap.eveScoutRefreshInterval = 3 * 60 * 1000;              // ms, like the server cache
    RegionMap.theraSystemId = 31000005;

    document.addEventListener('pf:feedKills', e => RegionMap.addFeedKills(e.detail));

    return RegionMap;
});
