define([
    'jquery',
    'app/init',
    'app/util',
    'app/map/util'
], ($, Init, Util, MapUtil) => {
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
     * -> k-space region map (in-game 2D layout, stargates) with the wormhole connections of all maps on top of it
     * -> shown in its own "Region" tab next to the map tabs
     * @type {RegionMap}
     */
    let RegionMap = class RegionMap {

        /**
         * @param containerEl   tab content element
         * @param options       {getLastMapId: () => int, openSystem: (mapId, mapSystemId) => void}
         */
        constructor(containerEl, options = {}){
            this._options = options;
            this._regionData = null;
            this._layout = null;
            this._follow = true;
            this._regionId = 0;
            this._locationId = 0;

            this._wrapperEl = Object.assign(document.createElement('div'), {className: 'pf-region-map'});

            // toolbar
            let toolbarEl = Object.assign(document.createElement('div'), {className: 'pf-region-map-toolbar'});
            this._selectEl = Object.assign(document.createElement('select'), {
                className: 'pf-region-map-select',
                title: 'Select region'
            });
            this._selectEl.append(new Option('loading…', '0'));

            this._followEl = Object.assign(document.createElement('i'), {
                className: 'fas fa-fw fa-crosshairs pf-region-map-button',
                title: 'Follow my location'
            });
            this._fitEl = Object.assign(document.createElement('i'), {
                className: 'fas fa-fw fa-expand-arrows-alt pf-region-map-button',
                title: 'Fit region'
            });
            toolbarEl.append(this._selectEl, this._followEl, this._fitEl);

            this._svgEl = svgEl('svg', {class: 'pf-region-map-svg'});
            this._linkLayerEl = svgEl('g', {class: 'pf-region-map-links'});
            this._whLayerEl = svgEl('g', {class: 'pf-region-map-wormholes'});
            this._nodeLayerEl = svgEl('g', {class: 'pf-region-map-nodes'});
            this._svgEl.append(this._linkLayerEl, this._whLayerEl, this._nodeLayerEl);

            this._infoEl = Object.assign(document.createElement('div'), {className: 'pf-region-map-info'});

            this._wrapperEl.append(this._svgEl, toolbarEl, this._infoEl);
            containerEl.append(this._wrapperEl);

            this.setObserver();
            this._initPromise = this.init();
        }

        /**
         * load stored view settings and the region list
         * @returns {Promise}
         */
        init(){
            return Promise.all([
                this.getStore().getItem(this.getStoreKey()),
                RegionMap.getRegions()
            ]).then(([view, regions]) => {
                if(view){
                    this._follow = view.follow !== false;
                    this._regionId = parseInt(view.regionId) || 0;
                }
                this.updateFollowIcon();

                this._selectEl.textContent = '';
                this._selectEl.append(new Option('- region -', '0'));
                for(let region of regions){
                    this._selectEl.append(new Option(region.name, region.id));
                }
            });
        }

        getStore(){
            return Util.getLocalStore('character');
        }

        getStoreKey(){
            return `${Util.getCurrentCharacterId()}.regionMap`;
        }

        /**
         * store current view settings
         */
        storeView(){
            this.getStore().setItem(this.getStoreKey(), {follow: this._follow, regionId: this._regionId});
        }

        updateFollowIcon(){
            this._followEl.classList.toggle('active', this._follow);
        }

        /**
         * tab became visible -> size to the window, start updates
         */
        show(){
            this.resize();
            this._initPromise.then(() => this.checkLocation(true));
            clearInterval(this._interval);
            // map data and location are updated by the map update loop -> redraw dynamic data regularly
            this._interval = setInterval(() => this.checkLocation(), RegionMap.updateInterval);
        }

        /**
         * tab got hidden -> stop updates
         */
        hide(){
            clearInterval(this._interval);
            this._interval = null;
        }

        /**
         * fill the browser window height below the tab bar
         */
        resize(){
            let top = this._wrapperEl.getBoundingClientRect().top + window.scrollY;
            this._wrapperEl.style.height = `${Math.max(400, window.innerHeight - top - 15)}px`;
        }

        /**
         * load a region (by regionId or by a systemId inside that region)
         * @param regionId
         * @param systemId
         * @returns {Promise}
         */
        loadRegion(regionId = 0, systemId = 0){
            return RegionMap.getRegionData(regionId, systemId).then(regionData => {
                if(!regionData || !regionData.id){
                    return false;
                }
                if(!this._regionData || this._regionData.id !== regionData.id){
                    this._regionData = regionData;
                    this._regionId = regionData.id;
                    this._selectEl.value = regionData.id;
                    this.storeView();
                    this.drawRegion();
                }
                return true;
            });
        }

        /**
         * check current character location
         * -> switch region if "follow" is active and location changed to another k-space region
         * @param force
         */
        checkLocation(force = false){
            let locationId = Util.getCurrentLocationData().id || 0;
            let locationChanged = locationId !== this._locationId;
            this._locationId = locationId;

            let promise = Promise.resolve(false);
            if(
                this._follow && locationId &&
                (force || (locationChanged && !(this._layout && this._layout.nodes.has(locationId) && !this._layout.nodes.get(locationId).border)))
            ){
                promise = this.loadRegion(0, locationId);
            }

            promise.then(loaded => {
                if(!loaded && force && !this._regionData && this._regionId){
                    // not following (or location is in w-space) -> show last region
                    return this.loadRegion(this._regionId);
                }
            }).then(() => this.drawOverlays());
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
            let inner = regionData.systems.filter(s => !s.border);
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
                w: Math.max(16, system.name.length * 5.6),     // dot + label below it
                h: 30,
                x0: x, y0: y,
                x: x, y: y
            });

            for(let system of inner){
                addNode(system, (posX(system) - minX) * scale, (posY(system) - minY) * scale);
            }

            // border systems (other regions): short step from their gate system, in their real direction
            for(let system of regionData.systems.filter(s => s.border)){
                let link = regionData.links.find(([a, b]) => (a === system.id && nodes.has(b)) || (b === system.id && nodes.has(a)));
                let gate = link ? nodes.get(link[0] === system.id ? link[1] : link[0]) : null;
                if(gate){
                    let hasPos = typeof system.x2d === 'number' || !use2d;
                    let dx = hasPos ? posX(system) - posX(gate.system) : 0;
                    let dy = hasPos ? posY(system) - posY(gate.system) : -1;
                    let len = Math.hypot(dx, dy) || 1;
                    addNode(system, gate.x0 + dx / len * RegionMap.systemSpacing, gate.y0 + dy / len * RegionMap.systemSpacing);
                }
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
            let top = Math.min(...list.map(n => n.y - 10));
            for(let node of list){
                node.x = Math.round(node.x - left + pad);
                node.y = Math.round(node.y - top + pad);
            }

            return {
                nodes: nodes,
                width: Math.max(...list.map(n => n.x + n.w / 2)) + pad,
                height: Math.max(...list.map(n => n.y + 20)) + pad
            };
        }

        // drawing ----------------------------------------------------------------------------------------------------

        /**
         * draw region systems and stargate links
         */
        drawRegion(){
            let regionData = this._regionData;
            this._layout = RegionMap.getLayout(regionData);
            let nodes = this._layout.nodes;

            this._linkLayerEl.replaceChildren();
            this._nodeLayerEl.replaceChildren();
            this._whLayerEl.replaceChildren();

            for(let [sourceId, targetId] of regionData.links){
                let a = nodes.get(sourceId);
                let b = nodes.get(targetId);
                let cls = ['pf-region-map-link'];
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
                    class: ['pf-region-map-node', node.border ? 'pf-region-map-node-border' : '', Util.getTrueSecClassForSystem(system.trueSec)].join(' ').trim(),
                    transform: `translate(${node.x},${node.y})`,
                    'data-id': system.id
                });

                let titleEl = svgEl('title');
                titleEl.textContent = `${system.name} (${system.trueSec.toFixed(1)})\n${system.constellation.name} - ${system.region.name}`;

                let labelEl = svgEl('text', {class: 'pf-region-map-label', y: 16, 'text-anchor': 'middle'});
                labelEl.textContent = system.name;

                groupEl.append(
                    titleEl,
                    svgEl('circle', {class: 'pf-region-map-ring', r: 10}),
                    svgEl('circle', {class: 'pf-region-map-dot', r: RegionMap.dotRadius}),
                    labelEl
                );

                if(node.border){
                    let regionEl = svgEl('text', {class: 'pf-region-map-label pf-region-map-label-region', y: 26, 'text-anchor': 'middle'});
                    regionEl.textContent = system.region.name;
                    groupEl.append(regionEl);
                }

                node.el = groupEl;
                this._nodeLayerEl.append(groupEl);
            }

            this.fitView();
            this.drawOverlays();
        }

        /**
         * collect data from all maps of the current user
         * -> systems by CCP systemId and their wormhole connections
         * @returns {{systems: Map, connections: Array, users: Map}}
         */
        static getMapsData(){
            let systems = new Map();        // CCP systemId => {name, alias, mapIds: Set}
            let connections = new Map();    // pair key => {source, target, types}
            let users = new Map();          // CCP systemId => Set of character ids

            for(let mapData of (Util.getCurrentMapData() || [])){
                let mapId = Util.getObjVal(mapData, 'config.id');
                let systemsById = new Map();
                for(let systemData of (Util.getObjVal(mapData, 'data.systems') || [])){
                    systemsById.set(systemData.id, systemData);
                    if(systemData.systemId){
                        let entry = systems.get(systemData.systemId) || {name: systemData.name, alias: '', mapIds: new Set()};
                        entry.alias = entry.alias || (systemData.alias !== systemData.name ? systemData.alias : '');
                        entry.mapIds.add(mapId);
                        systems.set(systemData.systemId, entry);
                    }
                }

                for(let connectionData of (Util.getObjVal(mapData, 'data.connections') || [])){
                    if(connectionData.scope === 'stargate'){
                        continue;
                    }
                    let source = systemsById.get(connectionData.source);
                    let target = systemsById.get(connectionData.target);
                    if(!source || !target){
                        continue;
                    }
                    let key = [source.systemId || `u${source.id}`, target.systemId || `u${target.id}`].sort().join('_');
                    connections.set(key, {
                        scope: connectionData.scope,
                        types: connectionData.type || [],
                        source: source,
                        target: target
                    });
                }
            }

            for(let mapUserData of (Util.getCurrentMapUserData() || [])){
                for(let systemUserData of (Util.getObjVal(mapUserData, 'data.systems') || [])){
                    let ids = users.get(systemUserData.id) || new Set();
                    for(let userData of (systemUserData.user || [])){
                        ids.add(userData.id);
                    }
                    users.set(systemUserData.id, ids);
                }
            }

            return {systems: systems, connections: [...connections.values()], users: users};
        }

        /**
         * css class for a wormhole connection, by its "worst" type
         * @param connection
         * @returns {string}
         */
        static getConnectionClass(connection){
            let types = connection.types;
            let cls = [`pf-region-map-wh`, `pf-region-map-wh-${connection.scope}`];
            if(types.includes('wh_critical')){
                cls.push('pf-region-map-wh-critical');
            }else if(types.includes('wh_reduced')){
                cls.push('pf-region-map-wh-reduced');
            }
            if(types.some(type => type.startsWith('wh_eol'))){
                cls.push('pf-region-map-wh-eol');
            }
            return cls.join(' ');
        }

        /**
         * draw dynamic data: wormholes, mapped systems, characters, current location
         */
        drawOverlays(){
            if(!this._layout){
                this._infoEl.textContent = this._follow ?
                    'Waiting for your location in k-space (or select a region)' : 'Select a region';
                return;
            }

            let nodes = this._layout.nodes;
            let mapsData = RegionMap.getMapsData();

            // nodes --------------------------------------------------------------------------------------------------
            for(let [systemId, node] of nodes){
                let el = node.el;
                el.classList.toggle('pf-region-map-node-mapped', mapsData.systems.has(systemId));
                el.classList.toggle('pf-region-map-node-current', systemId === this._locationId);

                let badgeEl = el.querySelector('.pf-region-map-badge');
                let userCount = (mapsData.users.get(systemId) || new Set()).size;
                if(userCount){
                    if(!badgeEl){
                        badgeEl = svgEl('g', {class: 'pf-region-map-badge', transform: 'translate(9,-9)'});
                        badgeEl.append(svgEl('circle', {r: 7}), svgEl('text', {'text-anchor': 'middle', 'dominant-baseline': 'central'}));
                        el.append(badgeEl);
                    }
                    badgeEl.querySelector('text').textContent = userCount;
                }else if(badgeEl){
                    badgeEl.remove();
                }
            }

            // wormholes ----------------------------------------------------------------------------------------------
            this._whLayerEl.replaceChildren();
            let stubCount = new Map();
            let whCount = 0;

            for(let connection of mapsData.connections){
                let a = nodes.get(connection.source.systemId);
                let b = nodes.get(connection.target.systemId);
                if(!a && !b){
                    continue;
                }
                whCount++;
                let cls = RegionMap.getConnectionClass(connection);

                if(a && b){
                    // both ends on this region map -> curved line
                    let mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
                    let dx = b.x - a.x, dy = b.y - a.y;
                    let bend = 0.2;
                    let cx = mx - dy * bend, cy = my + dx * bend;
                    this._whLayerEl.append(svgEl('path', {d: `M${a.x},${a.y} Q${cx},${cy} ${b.x},${b.y}`, class: cls}));
                }else{
                    // one end outside -> short "stub" with the other system name
                    let node = a || b;
                    let other = a ? connection.target : connection.source;
                    let index = stubCount.get(node) || 0;
                    stubCount.set(node, index + 1);

                    let angle = (-90 + 40 * (index % 2 ? Math.ceil(index / 2) : -Math.ceil(index / 2))) * Math.PI / 180;
                    let length = 34;
                    let x2 = node.x + Math.cos(angle) * length;
                    let y2 = node.y + Math.sin(angle) * length;

                    let label = other.alias && other.alias !== other.name ? `${other.alias}` : other.name;
                    if(other.security && other.security !== label && !/^(H|L|0\.0)$/.test(other.security)){
                        label = `${other.security} ${label}`;
                    }

                    let groupEl = svgEl('g', {class: cls + ' pf-region-map-wh-stub'});
                    let titleEl = svgEl('title');
                    titleEl.textContent = `${node.system.name} ⇄ ${other.name}${other.alias && other.alias !== other.name ? ` (${other.alias})` : ''}`;
                    let textEl = svgEl('text', {x: x2, y: y2 - 4, 'text-anchor': 'middle'});
                    textEl.textContent = label;
                    groupEl.append(
                        titleEl,
                        svgEl('line', {x1: node.x, y1: node.y, x2: x2, y2: y2}),
                        svgEl('circle', {cx: x2, cy: y2, r: 3}),
                        textEl
                    );
                    this._whLayerEl.append(groupEl);
                }
            }

            let regionName = this._regionData ? this._regionData.name : '';
            this._infoEl.textContent = `${regionName}: ${whCount} wormhole connection${whCount === 1 ? '' : 's'} from your maps`;
        }

        // view (pan/zoom) --------------------------------------------------------------------------------------------

        setViewBox(x, y, w, h){
            this._viewBox = {x, y, w, h};
            this._svgEl.setAttribute('viewBox', `${x} ${y} ${w} ${h}`);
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
         * set observer (toolbar, pan/zoom, click, resize)
         */
        setObserver(){
            // region select
            this._selectEl.addEventListener('change', () => {
                let regionId = parseInt(this._selectEl.value) || 0;
                if(regionId){
                    this._follow = false;
                    this.updateFollowIcon();
                    this.loadRegion(regionId).then(() => this.storeView());
                }
            });

            // follow location
            this._followEl.addEventListener('click', () => {
                this._follow = !this._follow;
                this.updateFollowIcon();
                this.storeView();
                if(this._follow){
                    this.checkLocation(true);
                }
            });

            this._fitEl.addEventListener('click', () => this.fitView());

            // zoom (mouse wheel)
            this._svgEl.addEventListener('wheel', e => {
                e.preventDefault();
                this.zoom(e.deltaY > 0 ? 1.15 : 1 / 1.15, e.clientX, e.clientY);
            }, {passive: false});

            // pan (drag)
            let drag = null;
            this._svgEl.addEventListener('pointerdown', e => {
                if(e.button !== 0 || !this._viewBox){
                    return;
                }
                drag = {x: e.clientX, y: e.clientY, vb: Object.assign({}, this._viewBox), moved: false};
                this._svgEl.setPointerCapture(e.pointerId);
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
                if(!drag){
                    return;
                }
                let moved = drag.moved;
                drag = null;
                this._svgEl.classList.remove('dragging');

                if(!moved && e.type === 'pointerup'){
                    // click on a system -> select it on the active map (if it is there)
                    let nodeEl = document.elementFromPoint(e.clientX, e.clientY);
                    nodeEl = nodeEl ? nodeEl.closest('.pf-region-map-node') : null;
                    if(nodeEl){
                        this.onSystemClick(parseInt(nodeEl.dataset.id));
                    }
                }
            };
            this._svgEl.addEventListener('pointerup', endDrag);
            this._svgEl.addEventListener('pointercancel', endDrag);

            // keep the scale on resize, adapt the visible area to the new aspect ratio
            this._resizeObserver = new ResizeObserver(() => {
                if(this._layout && this._viewBox){
                    let rect = this._svgEl.getBoundingClientRect();
                    if(rect.width && rect.height){
                        let vb = this._viewBox;
                        this.setViewBox(vb.x, vb.y, vb.w, vb.w * rect.height / rect.width);
                    }
                }
            });
            this._resizeObserver.observe(this._svgEl);

            window.addEventListener('resize', () => {
                if(this._interval){
                    this.resize();
                }
            });
        }

        /**
         * click on a system -> open the map that has it (last used map first) and select it there
         * @param systemId  CCP systemId
         */
        onSystemClick(systemId){
            let lastMapId = this._options.getLastMapId ? this._options.getLastMapId() : 0;
            let mapsData = Util.getCurrentMapData() || [];
            mapsData = [
                ...mapsData.filter(mapData => mapData.config.id === lastMapId),
                ...mapsData.filter(mapData => mapData.config.id !== lastMapId)
            ];
            for(let mapData of mapsData){
                let systemData = MapUtil.getSystemDataFromMapData(mapData, systemId, 'systemId');
                if(systemData){
                    if(this._options.openSystem){
                        this._options.openSystem(mapData.config.id, systemData.id);
                    }
                    return;
                }
            }
        }

        // static data (cached for all instances) ------- --------------------------------------------------------------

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
        static getRegionData(regionId = 0, systemId = 0){
            let cache = RegionMap._regionCache;
            if(regionId && cache.has(regionId)){
                return Promise.resolve(cache.get(regionId));
            }
            if(!regionId && systemId){
                for(let regionData of cache.values()){
                    if(regionData.systems.some(system => system.id === systemId && !system.border)){
                        return Promise.resolve(regionData);
                    }
                }
            }
            return Util.request('GET', 'Region', regionId, regionId ? {} : {systemId: systemId})
                .then(payload => {
                    let regionData = payload.data;
                    if(regionData && regionData.id){
                        cache.set(regionData.id, regionData);
                        return regionData;
                    }
                    return null;
                })
                .catch(() => null);
        }
    };

    RegionMap.systemSpacing = 70;                                   // px between neighbouring systems
    RegionMap.dotRadius = 6;
    RegionMap.updateInterval = 3000;                                // ms between redraws of dynamic data
    RegionMap._regionCache = new Map();
    RegionMap._regionsPromise = null;

    return RegionMap;
});
