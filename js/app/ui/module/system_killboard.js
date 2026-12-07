/**
 * System killboard module
 */

define([
    'jquery',
    'app/init',
    'app/util',
    'module/base',
    'app/map/util'
], ($, Init, Util, BaseModule, MapUtil) => {
    'use strict';

    let SystemKillboardModule = class SystemKillboardModule extends BaseModule {
        constructor(config = {}) {
            super(Object.assign({}, new.target.defaultConfig, config));
        }

        /**
         * module header
         * @param text
         * @returns {HTMLDivElement}
         */
        newHeaderElement(text){
            let headEl = super.newHeaderElement(text);

            // WebSocket status
            let wsStatusEl = Object.assign(document.createElement('h5'), {
                className: this._config.wsStatusWrapperClass
            });
            this._iconWsEl = this.newIconElement([
                'fa-circle', 'fa-fw', 'txt-color', this._config.wsStatusClass
            ]);
            wsStatusEl.append(this._iconWsEl);

            // toolbar
            let toolbarEl = this.newHeadlineToolbarElement();
            this._iconFilterEl = this.newIconElement([
                'fa-filter', 'fa-fw',
                this._config.moduleHeadlineIconClass
            ]);

            let iconKbEl = this.newIconElement([
                'fa-external-link-alt', 'fa-fw',
                this._config.moduleHeadlineIconClass
            ]);
            iconKbEl.setAttribute('title', 'zkillboard.com');
            iconKbEl.onclick = e => this.openKillboardUrl(e);
            
            let iconRegKbEl = this.newIconElement([
                'fa-map-marked-alt', 'fa-fw',
                this._config.moduleHeadlineIconClass
            ]);
            iconRegKbEl.setAttribute('title', 'zkillboard.com region');
            iconRegKbEl.onclick = e => this.openKillboardUrlRegion(e);

            toolbarEl.append(iconRegKbEl, iconKbEl, this._iconFilterEl);
            headEl.append(wsStatusEl, toolbarEl);

            return headEl;
        }

        /**
         * HTTP request
         * @param url
         * @returns {Promise}
         */
        request(url){
            return new Promise((resolve, reject) => {
                let handleResponse = response => {
                    if(response.url.startsWith('https://esi.evetech.net/')){
                        SystemKillboardModule.reportEsiLimits(response);
                    }
                    return response.json()
                        .then((json) => {
                            if(!response.ok){
                                return Promise.reject(Object.assign({}, json, {
                                    status: response.status,
                                    retryAfter: parseInt(response.headers.get('Retry-After')) || 60,
                                    statusText: response.statusText,
                                }));
                            }
                            return json;
                        });
                };

                fetch(url)
                    .then(handleResponse)
                    .then((result) => {
                        resolve(result);
                    }).catch((e) => {
                        console.error(url, e);

                        let title = e.status ? e.status : e;
                        let text = e.error ? e.error : url;
                        if(e.status === 429){
                            SystemKillboardModule.esiPausedUntil = Date.now() + e.retryAfter * 1000;
                            title = 'ESI rate limit';
                            text = `Only cached kills are loaded for the next ${e.retryAfter} seconds`;
                        }
                        this.showNotify({title: title, text: text, type: e.status === 429 ? 'warning' : 'error'});

                        reject(e);
                    }).finally(() => {
                        $(this.moduleElement).hideLoadingAnimation();
                    });
            });
        }

        /**
         * get zKillboard data
         * @returns {Promise}
         */
        getSystemKillsData(){
            // check for cached responses "short term cache"
            let cacheKey = SystemKillboardModule.getCacheKey('systemId', this._systemData.systemId);
            let result = SystemKillboardModule.getCache('zkb').get(cacheKey);
            if(result){
                // could also be an empty array!
                return Promise.resolve(result);
            }else{
                return new Promise(resolve => {
                    $(this.moduleElement).showLoadingAnimation();

                    // get kills within the last 24h
                    let timeFrameInSeconds = 60 * 60 * 24;

                    let url = `${Init.url.zKillboard}/solarSystemID/${this._systemData.systemId}/pastSeconds/${timeFrameInSeconds}/`;

                    this.request(url).then(result => {
                        if(result.error){
                            // successful request with error response
                            this.showNotify({title: 'Data fetch() from zKillboard failed', text: result.error, type: 'error'});
                            return Promise.reject(result);
                        }else{
                            // zkb result needs to be cached and becomes reduced on "load more"
                            SystemKillboardModule.getCache('zkb').set(cacheKey, result);
                            return result;
                        }
                    }).then(result => resolve(result)).catch(e => {
                        console.error(e);
                        this.showNotify({title: 'Data fetch() from zKillboard failed', text: e, type: 'error'});
                    });
                });
            }
        }

        /**
         * render module
         * @param mapId
         * @param systemData
         * @returns {HTMLElement}
         */
        render(mapId, systemData){
            this._mapId = mapId;
            this._systemData = systemData;

            // request graph data and store result promise
            // -> module is not full rendered jet
            this._dataPromise = this.getSystemKillsData();

            this._bodyEl = Object.assign(document.createElement('div'), {
                className: this._config.bodyClassName
            });
            this.moduleElement.append(this._bodyEl);

            this.setModuleObserver();

            // init R2Z2 polling connection
            SystemKillboardModule.initPoller();

            return this.moduleElement;
        }

        /**
         * init module
         */
        init(){
            super.init();

            // subscribe this module instance to the zKB WebSocket
            SystemKillboardModule.subscribeToWS(this);
            this.updateWsStatus();

            // show "historic" killmails
            if(this._dataPromise instanceof Promise){
                this._dataPromise
                    .then(result => {
                        this._killboardLabelEl = this.newLabelElement('recent kills within the last hour', [
                            'label-warning', this._config.labelRecentKillsClass, 'hidden'
                        ]);

                        if(result.length){
                            // kills found
                            this._killboardEl = document.createElement('ul');
                            this._killboardEl.classList.add(this._config.systemKillboardListClass);

                            this._bodyEl.append(
                                this._killboardLabelEl,
                                this._killboardEl,
                                this.newControlElement('load more', [this._config.moduleHeadlineIconClass])
                            );

                            // set a "local" copy of all indexes from cached response
                            // -> this "local" array gets reduces when KM gets loaded
                            // -> manipulation does NOT affect cached data
                            this._tempZkbKillmailIndexes = Object.keys(result);

                            // ask once for all kills this list can show
                            this._serverKillmails = SystemKillboardModule.getServerKillmails(
                                result.slice(0, this._config.maxCountKillHistoric)
                            );

                            this.showKills(this._config.chunkCountKills);
                        }else{
                            // no kills found
                            this._bodyEl.append(
                                this.newLabelElement('No kills found within the last 24h', ['label-success'])
                            );
                        }
                })
                .catch(e => {
                    console.error(e);
                });
            }
        }

        beforeHide(){
            super.beforeHide();
            SystemKillboardModule.unsubscribeFromWS(this);
        }

        /**
         * load a chunk of killmails and render them
         * @param chunkSize
         */
        showKills(chunkSize){
            if(chunkSize){
                let cacheKey = SystemKillboardModule.getCacheKey('systemId', this._systemData.systemId);
                let result = SystemKillboardModule.getCache('zkb').get(cacheKey);

                if(
                    this._killboardEl.children.length < this._config.maxCountKillHistoric &&
                    (this._tempZkbKillmailIndexes || []).length &&
                    (result || []).length
                ){
                    // next killmail to load -> reduce "local" index array
                    let nextZkb = result[this._tempZkbKillmailIndexes.shift()];
                    if(nextZkb){
                        if(nextZkb.zkb.npc && !(this._filterStreams || []).includes('npc')){
                            this.showKills(chunkSize);
                            return;
                        }
                        this.loadKillmailData({
                            killId: parseInt(nextZkb.killmail_id) || 0,
                            hash: nextZkb.zkb.hash
                        }, {
                            chunkSize: --chunkSize,
                            zkb: nextZkb.zkb
                        }, 'renderKillmail');
                    }else{
                        console.warn('Killmail not found in local zkb cache');
                    }
                }else{
                    // no more kills available OR max kills reached
                    this.moduleElement.querySelector('.' + this._config.controlAreaClass).style.display = 'none';
                }
            }
        }

        /**
         * get killmail data from ESI
         * @param requestData
         * @param context
         * @param callback
         */
        loadKillmailData(requestData, context, callback){
            let cacheKey = SystemKillboardModule.getCacheKey('killmail', requestData.killId);
            let cacheItem = SystemKillboardModule.getCache('killmail').get(cacheKey);
            if(cacheItem){
                // ... already cached -> show cache killmail
                this[callback](cacheItem.zkb, cacheItem.killmailData, cacheItem.systemData, context.chunkSize)
                    .then(payload => this.showKills(payload.data.chunkSize))
                    .catch(e => console.error(e));
            }else{
                // ...not cached -> ask the server, then ESI
                (this._serverKillmails || Promise.resolve({})).then(serverKillmails => {
                    let killmailData = serverKillmails[requestData.killId];
                    if(killmailData){
                        return killmailData;
                    }
                    if(Date.now() < SystemKillboardModule.esiPausedUntil){
                        return Promise.reject(new Error('ESI paused'));
                    }

                    let url = 'https://esi.evetech.net/latest/killmails/' + requestData.killId + '/' + requestData.hash + '/';
                    return this.request(url).then(killmailData => {
                        SystemKillboardModule.storeServerKillmail(requestData.hash, killmailData);
                        return killmailData;
                    });
                }).then(killmailData => {
                    let systemData = SystemKillboardModule.getSystemDataForCache(this._systemData);
                    SystemKillboardModule.getCache('killmail').set(cacheKey, {zkb: context.zkb, killmailData: killmailData, systemData: systemData});

                    this[callback](context.zkb, killmailData, systemData, context.chunkSize)
                        .then(payload => this.showKills(payload.data.chunkSize))
                        .catch(e => console.error(e));
                }).catch(e => {
                    // request failed -> skip this and load next
                    console.warn(e);
                    this.showKills(context.chunkSize);
                });
            }
        }

        /**
         * killmails the server has cached
         * -> every killmail is cached on its own, a different list only misses the new ones
         * @param zkbList zKillboard entries
         * @returns {Promise<Object>} killmails by Id, empty if the server can not be asked
         */
        static getServerKillmails(zkbList){
            let hashes = {};
            zkbList.forEach(entry => {
                let killId = parseInt(entry.killmail_id) || 0;
                if(killId && !SystemKillboardModule.getCache('killmail').get(SystemKillboardModule.getCacheKey('killmail', killId))){
                    hashes[killId] = entry.zkb.hash;
                }
            });

            if(!Object.keys(hashes).length){
                return Promise.resolve({});
            }

            return Promise.resolve($.ajax({
                type: 'POST',
                url: '/api/Killboard/cached',
                data: {hashes: hashes},
                dataType: 'json',
                timeout: 5000
            })).catch(() => ({}));
        }

        /**
         * @param hash
         * @param killmailData as received from ESI
         */
        static storeServerKillmail(hash, killmailData){
            $.ajax({
                type: 'POST',
                url: '/api/Killboard/store',
                data: {hash: hash, killmail: JSON.stringify(killmailData)}
            });
        }

        /**
         * @param zkb
         * @param attackersCount
         * @returns {{color: string, label: string}}
         */
        getAttackerBadgeData(zkb, attackersCount){
            let color, label;
            if(zkb.solo){
                color = '#5cb85c';
                label = 'solo';
            }else if(zkb.npc){
                color = '#d747d6';
                label = 'npc';
            }else if(attackersCount){
                color = '#adadad';
                label = attackersCount;
            }
            return {color, label};
        }

        /**
         * render a single killmail
         * @param zkbData
         * @param killmailData
         * @param systemData
         * @param chunkSize
         * @param position
         * @returns {Promise<any>}
         */
        renderKillmail(zkbData, killmailData, systemData, chunkSize, position = 'bottom'){
            return new Promise((resolve, reject) => {
                if(!this._killboardEl){
                    // killboard element might not be rendered at this point (e.g. if new kills pushed to WS)
                    return reject(new ReferenceError('Could not render killmail. KB element not found.'));
                }

                let attackers = BaseModule.Util.getObjVal(killmailData, 'attackers') || [];
                let attackersCount = attackers.length;
                let attackerFinal = attackers.find(attacker => attacker.final_blow);


                let data = {
                    zkb: zkbData,
                    killmail: killmailData,
                    system: systemData,
                    killTimeEve: String(killmailData.killmail_time).replace('T', ' ').slice(0, 16) + ' EVE',
                    isPodKill: BaseModule.Util.getObjVal(killmailData, 'victim.ship_type_id') === 670, // POD shipId
                    attackersCount: attackersCount,
                    attackerFinal: attackerFinal,
                    attackerBadge: this.getAttackerBadgeData(zkbData, attackersCount),
                    config: this._config,
                    zKillboardUrl: 'https://zkillboard.com',
                    ccpImageServerUrl: Init.url.ccpImageServer,
                    imgUrlType: () => {
                        return (val, render) => this.getImageUrl('types', parseInt(render(val)) || 0, 64);
                    },
                    imgUrlChar: () => {
                        return (val, render) => this.getImageUrl('characters', parseInt(render(val)) || 0);
                    },
                    imgUrlCorp: () => {
                        return (val, render) => this.getImageUrl('corporations', parseInt(render(val)) || 0);
                    },
                    imgUrlAlly: () => {
                        return (val, render) => this.getImageUrl('alliances', parseInt(render(val)) || 0);
                    },
                    iskFormat: () => {
                        return (val, render) => {
                            return Util.formatPrice(render(val));
                        };
                    },
                };

                requirejs(['text!templates/modules/killmail.html', 'mustache'], (template, Mustache) => {
                    let resolveRender = () => resolve({
                        action: 'renderKillmail',
                        data: {
                            chunkSize: chunkSize
                        }
                    });

                    // the live stream and the zKillboard history can both deliver the same kill
                    if(this.isKillListed(killmailData.killmail_id)){
                        return resolveRender();
                    }

                    // render killmail entry
                    let insertPos = ['append', 'beforeend'];
                    let animationPos = 'lastChild';
                    if(position === 'top'){
                        insertPos = ['prepend', 'afterbegin'];
                        animationPos = 'firstChild';
                    }

                    this._killboardEl.insertAdjacentHTML(insertPos[1], Mustache.render(template, data));

                    // standings are added afterwards, a slow ESI must not delay the killmails
                    let killEl = this._killboardEl[animationPos];
                    killEl.dataset.killId = killmailData.killmail_id;
                    SystemKillboardModule.updateAge(killEl.querySelector('time'));
                    SystemKillboardModule.updateRecentLabel(this._killboardEl);
                    SystemKillboardModule.getStandings().then(standings => {
                        SystemKillboardModule.markStanding(killEl, 'victim', standings, killmailData.victim);
                        SystemKillboardModule.markStanding(killEl, 'attacker', standings, attackerFinal);
                    });

                    SystemKillboardModule.showNames(killEl);

                    // animate kill li-element
                    $(this._killboardEl[animationPos]).velocity('transition.expandIn', {
                        display: 'flex',
                        complete: function(){
                            $(this).initTooltips();
                        }
                    }, {
                        display: 'flex'
                    });

                    resolveRender();
                });
            });
        }

        /**
         * @param killId
         * @returns {boolean}
         */
        isKillListed(killId){
            return !!(this._killboardEl && this._killboardEl.querySelector(`[data-kill-id="${killId}"]`));
        }

        /**
         * contact standings of the current character, by character/corporation/alliance Id
         * -> resolves with an empty object if they can not be loaded
         * @returns {Promise<Object>}
         */
        static getStandings(){
            let now = Date.now();
            if(!SystemKillboardModule.standingsPromise || now > SystemKillboardModule.standingsExpire){
                // short, the server caches the contacts itself
                SystemKillboardModule.standingsExpire = now + 60 * 1000;
                SystemKillboardModule.standingsPromise = Promise.resolve($.ajax({
                    url: '/api/Killboard/standings',
                    dataType: 'json',
                    timeout: 30000
                })).then(standings => standings || {})
                    .catch(() => ({}));
            }
            return SystemKillboardModule.standingsPromise;
        }

        /**
         * show how long ago a kill happened, the exact EVE time is in the tooltip
         * @param timeEl
         */
        static updateAge(timeEl){
            let minutes = Math.max(0, Math.floor((Date.now() - Date.parse(timeEl.dateTime)) / 60000));
            let hours = Math.floor(minutes / 60);

            let label = 'just now';
            if(hours >= 24){
                label = `${Math.floor(hours / 24)}d ${hours % 24}h ago`;
            }else if(hours){
                label = `${hours}h ${minutes % 60}m ago`;
            }else if(minutes){
                label = `${minutes}m ago`;
            }

            timeEl.textContent = label;
            timeEl.classList.toggle('pf-kill-age-fresh', minutes < 15);
            timeEl.classList.toggle('pf-kill-age-recent', minutes >= 15 && minutes < 60);
        }

        /**
         * show the "recent kills" hint above a list while it has a kill of the last hour
         * @param listEl
         */
        static updateRecentLabel(listEl){
            listEl.previousElementSibling.classList.toggle('hidden',
                !listEl.querySelector('.pf-kill-age-fresh, .pf-kill-age-recent'));
        }

        /**
         * kill ages are relative and must keep counting
         * -> one ticker for the whole page, modules are not always told when they get removed
         */
        static refreshAges(){
            document.querySelectorAll('.pf-system-killboard-list time').forEach(SystemKillboardModule.updateAge);
            document.querySelectorAll('.pf-system-killboard-list').forEach(SystemKillboardModule.updateRecentLabel);
        }

        /**
         * mark the portrait of a victim/attacker with the standing towards them
         * -> the most specific contact wins: character, corporation, alliance
         * @param killEl
         * @param role
         * @param standings
         * @param pilot
         */
        static markStanding(killEl, role, data, pilot){
            let standings = data.standings || {};
            let linkEl = killEl.querySelector(`[data-pilot="${role}"]`);
            if(!linkEl || !pilot){
                return;
            }

            // no frames for NPCs: no character, and no player corporation (those start above NPC corporation Ids)
            if(!pilot.character_id && !(pilot.corporation_id >= 2000000)){
                return;
            }

            let id = [pilot.character_id, pilot.corporation_id, pilot.alliance_id]
                .find(entityId => entityId && standings[entityId] !== undefined);
            let standing = id ? standings[id] : 0;

            // grey only if all contacts were read, otherwise an unmarked pilot might be anything
            if(!standing && !data.complete){
                return;
            }

            let level = 'neutral';
            if(standing > 0){
                level = standing > 5 ? 'excellent' : 'good';
            }else if(standing < 0){
                level = standing < -5 ? 'terrible' : 'bad';
            }

            linkEl.classList.add('pf-standing', `pf-standing-${level}`);

            if(role === 'victim' && standing > 0){
                killEl.classList.add('pf-kill-loss');
            }
        }

        /**
         * replace the tooltips of a kill with character/corporation/alliance names
         * -> the Ids are taken from the zKillboard links
         * @param killEl
         */
        static showNames(killEl){
            let cache = SystemKillboardModule.nameCache;
            let links = Array.from(killEl.querySelectorAll('a[href]')).map(linkEl => {
                let match = linkEl.getAttribute('href').match(/\/(?:character|corporation|alliance)\/(\d+)\//);
                // the tooltip is either on the link or on its image
                let tooltipEl = linkEl.hasAttribute('title') || linkEl.hasAttribute('data-original-title') ?
                    linkEl : linkEl.querySelector('img[title], img[data-original-title]');
                return {id: match ? Number(match[1]) : 0, tooltipEl: tooltipEl};
            }).filter(link => link.id && link.tooltipEl);
            let ids = Array.from(new Set(links.map(link => link.id))).filter(id => !cache.has(id));

            let request = ids.length ?
                Promise.resolve($.ajax({
                    type: 'POST',
                    url: '/api/Killboard/names',
                    data: {ids: ids},
                    dataType: 'json'
                })).then(names => Object.keys(names).forEach(id => cache.set(Number(id), names[id]))) :
                Promise.resolve();

            request.then(() => links.forEach(({id, tooltipEl}) => {
                let name = cache.get(id);
                if(name){
                    // tooltips might be initialized already -> they keep the text in "data-original-title"
                    tooltipEl.setAttribute(tooltipEl.hasAttribute('data-original-title') ? 'data-original-title' : 'title', name);
                }
            })).catch(e => console.warn(e));
        }

        /**
         * remove last killmail list entry
         */
        removeKillmail(){
            if(this._killboardEl){
                let lastEl = this._nextToRemove || (this._listStreamHeadline ? this._listStreamHeadline.previousElementSibling : null) || this._killboardEl.lastChild;
                if(lastEl){
                    this._nextToRemove = lastEl.previousElementSibling;
                    this._killboardEl.removeChild(lastEl);
                }
            }
        }

        /**
         * get image src URL
         * @param resourceType
         * @param resourceId
         * @param size
         * @returns {string}
         */
        getImageUrl(resourceType, resourceId, size = 32){
            if(resourceId){
                return BaseModule.Util.eveImageUrl(resourceType, resourceId, size);
            }
            if(resourceType === 'characters'){
                return `https://images.evetech.net/characters/1/portrait?size=${size}`;
            }
            return '#';
        }

        /**
         * Li headline (devider)
         * @param text
         * @returns {HTMLLIElement}
         */
        newListItemHeadElement(text){
            let listHeadEl = Object.assign(document.createElement('li'), {
                className: ['flex-row', 'flex-between', 'media', this._config.systemKillboardListHeadClass].join(' ')
            });

            let iconDownEl = this.newIconElement(['fa-angle-double-down']);
            let iconUpEl = this.newIconElement(['fa-angle-double-up']);
            let headlineIconLeftEl = Object.assign(this.newHeadlineElement(), {
                className: 'flex-col'
            });
            let headlineIconRightEl = Object.assign(this.newHeadlineElement(), {
                className: 'flex-col'
            });
            headlineIconLeftEl.append(iconDownEl);
            headlineIconRightEl.append(iconUpEl);

            let headlineLeftEl = this.newHeadlineElement(text);
            headlineLeftEl.classList.add('flex-col', 'flex-grow', 'media-body');
            let headlineRightEl = this.newHeadlineElement('Killstream');
            headlineRightEl.classList.add('flex-col', 'flex-grow', 'media-body', 'text-right');

            listHeadEl.append(headlineIconLeftEl, headlineLeftEl, headlineRightEl, headlineIconRightEl);
            return listHeadEl;
        }

        /**
         * set module observer
         */
        setModuleObserver(){
            this.setFilterIconObserver();

            $(this.moduleElement).initTooltips({
                placement: 'top'
            });

            this.moduleElement.addEventListener('click', e => {
                if(e.target.closest('.' + this._config.controlAreaClass)){
                    e.stopPropagation();
                    this.showKills(this._config.chunkCountKills);
                }
            });
        }

        /**
         * init filter icon for WebSocket streams
         */
        setFilterIconObserver(){
            let cacheKey = `map_${this._mapId}.streams`;
            this.getLocalStore().getItem(cacheKey).then(streams => {
                if(!streams){
                    // not saved yet -> default streams
                    streams = ['system', 'map', 'npc'];
                    this.getLocalStore().setItem(cacheKey, streams);
                }
                this._filterStreams = streams;

                let sourceOptions = [{
                    value: 'system',
                    text: `System (${this._systemData.name})`
                },{
                    value: 'map',
                    text: `Map (${BaseModule.Util.getObjVal(BaseModule.Util.getCurrentMapData(this._mapId), 'config.name')})`
                },{
                    value: 'all',
                    text: `All (New Eden)`
                },{
                    value: 'npc',
                    text: 'NPC kills'
                }];

                $(this._iconFilterEl).editable({
                    // toggle: 'manual',
                    mode: 'popup',
                    type: 'checklist',
                    showbuttons: false,
                    onblur: 'submit',
                    highlight: false,
                    title: 'Streams',
                    placement: 'left',
                    pk: this._mapId,
                    value: this._filterStreams,
                    source: sourceOptions,
                    emptyclass: '',
                    emptytext: '',
                    display: function(value, sourceData){
                        // update filter badge
                        if(
                            value && sourceData &&
                            value.length < sourceData.length
                        ){
                            this.dataset.badge = String(value.length);
                        }else{
                            delete this.dataset.badge;
                        }
                    },
                    viewport: {
                        selector: this.moduleElement,
                        padding: 5
                    }
                });

                $(this._iconFilterEl).on('save', (e, params) => {
                    this.getLocalStore().setItem(cacheKey, params.newValue).then(streams => this._filterStreams = streams);
                });

                $(this._iconFilterEl).on('shown', (e, editable) => {
                    this.renderExcludeListInPopover(editable);
                });
            });
        }

        renderExcludeListInPopover(editable){
            let formEl = editable.container.$form[0];
            let existing = formEl.querySelector('.pf-kb-exclude-list');
            if(existing) existing.remove();

            let excluded = SystemKillboardModule.getExcludedSystems(this._mapId);
            if(!excluded.length) return;

            let wrapperEl = Object.assign(document.createElement('div'), {
                className: 'pf-kb-exclude-list'
            });

            let labelEl = Object.assign(document.createElement('div'), {
                className: 'pf-kb-exclude-label',
                textContent: 'Excluded systems'
            });
            wrapperEl.append(labelEl);

            excluded.forEach(sys => {
                let tagEl = Object.assign(document.createElement('div'), {
                    className: 'pf-kb-exclude-tag'
                });

                let removeEl = Object.assign(document.createElement('span'), {
                    className: 'pf-kb-exclude-remove',
                    innerHTML: '&times;'
                });
                removeEl.addEventListener('click', () => {
                    SystemKillboardModule.toggleExcludedSystem(this._mapId, sys.systemId, sys.name);
                    this.renderExcludeListInPopover(editable);
                });

                let nameEl = document.createTextNode(sys.name || sys.systemId);
                tagEl.append(removeEl, nameEl);
                wrapperEl.append(tagEl);
            });

            formEl.append(wrapperEl);
        }

        /**
         * open external zKillboard URL
         * @param e
         */
        openKillboardUrl(e){
            e.stopPropagation();
            window.open(`//zkillboard.com/system/${this._systemData.systemId}/`, '_blank');
        }

        /**
         * check if killmailData matches any killStream (live R2Z2 stream only)
         * @param killmailData
         * @param zkbData
         * @returns {boolean}
         */
        filterKillmailByStreams(killmailData, zkbData){
            let streams = this._filterStreams || [];
            let locationMatch = !!(streams.includes('all') ||
                (streams.includes('system') && this._systemData.systemId === killmailData.solar_system_id) ||
                (streams.includes('map') && MapUtil.getSystemData(this._mapId, killmailData.solar_system_id, 'systemId')));
            if(!locationMatch) return false;
            if(zkbData && zkbData.npc && !streams.includes('npc')) return false;
            let excluded = SystemKillboardModule.getExcludedSystems(this._mapId);
            if(excluded.some(s => s.systemId === killmailData.solar_system_id)) return false;
            return true;
        }

        /**
         * callback for WebSocket responses
         * @param zkbData
         * @param killmailData
         */
        async onWsMessage(zkbData, killmailData){
            // check if killmail belongs to current filtered "streams"
            // a listed kill must not count towards the stream limit or add the headline
            if(this.filterKillmailByStreams(killmailData, zkbData) && !this.isKillListed(killmailData.killmail_id)){
                
                if(!this._killboardEl){
                    // Remove label which indicates that there are no kills
                    let noKillsEl = this._bodyEl.querySelector('.label-success');
                    if(noKillsEl){
                        this._bodyEl.removeChild(noKillsEl);
                    }
                    
                    // Initialize necessary container nodes
                    this._killboardEl = document.createElement('ul');
                    this._killboardEl.classList.add(this._config.systemKillboardListClass);
                    
                    this._bodyEl.append(
                        this._killboardLabelEl,
                        this._killboardEl
                    );
                }
                
            
            
                // check max limit for WS kill entries
                this._countKillsWS = (this._countKillsWS || 0) + 1;
                if(this._countKillsWS > this._config.maxCountKillsWS){
                    // remove oldest KM
                    this.removeKillmail();
                }

                // add headline before first WS killmail gets added to top
                if(this._killboardEl && this._countKillsWS === 1){
                    this._listStreamHeadline = this.newListItemHeadElement(this._systemData.name);
                    this._killboardEl.prepend(this._listStreamHeadline);
                }

                // get systemData for killmailData
                // -> systemData should exist if KM belongs to any system on any map
                let systemData = MapUtil.getSystemData(this._mapId, killmailData.solar_system_id, 'systemId') || null;

                // for kills from systems not on any map (e.g. 'all' stream), look up the name via ESI
                if(!systemData){
                    let name = await SystemKillboardModule.getSystemName(killmailData.solar_system_id);
                    if(name) systemData = {name};
                }

                this.renderKillmail(zkbData, killmailData, systemData, 0, 'top')
                    .catch(e => console.warn(e));
            }
        }

        /**
         * update module with current WebSocket status
         */
        updateWsStatus(){
            let isSuccess = false;
            let isWarning = false;
            let isError = false;
            let title = 'unknown';
            switch(SystemKillboardModule.wsStatus){
                case 1: // connecting
                    title = 'connecting…';
                    isWarning = true;
                    break;
                case 2: // connected
                    title = 'connected';
                    isSuccess = true;
                    break;
                case 3: // error
                    title = 'error';
                    isError = true;
                    break;
                case 4: // close
                    title = 'closed';
                    isError = true;
                    break;
            }


            this._iconWsEl.classList.toggle('txt-color-green', isSuccess);
            this._iconWsEl.classList.toggle('txt-color-orange', isWarning);
            this._iconWsEl.classList.toggle('txt-color-red', isError);
            this._iconWsEl.setAttribute('title', title);

            $(this._iconWsEl).destroyTooltips().initTooltips({
                placement: 'top'
            });
        }

        /**
         * reduce full systemData to minimal data that should be cached with a KM
         * @param systemData
         * @returns {*}
         */
        static getSystemDataForCache(systemData){
            return systemData ? {id: systemData.systemId, name: systemData.name} : null;
        }

        /**
         * get all systems from all maps, that might be relevant for any cache stream
         * -> KMs belonging to any of these systems are cached
         * @returns {Object}
         */
        static getWsRelevantSystemsFromMaps(){
            let cacheKey = SystemKillboardModule.getCacheKey('tempSystemsData', 1);
            let systemsData = SystemKillboardModule.getCache('zkb').get(cacheKey);

            if(!systemsData){
                // KB cache ist for all maps (not just the current one)
                let mapsData = BaseModule.Util.getCurrentMapData() || [];
                systemsData = mapsData.reduce(
                    (accAll, mapData) => Object.assign(
                        accAll,
                        (BaseModule.Util.getObjVal(mapData, 'data.systems') || []).reduce(
                            (accMap, systemData) => Object.assign(
                                accMap,
                                {[systemData.systemId]: this.getSystemDataForCache(systemData)}
                            ), {})
                    ), {});

                SystemKillboardModule.getCache('zkb').set(cacheKey, systemsData);
            }
            return systemsData;
        }

        /**
         * cache WebSocket response if it is relevant for us
         * @param response
         * @returns {*[]}
         */
        static cacheWsResponse(response){
            let zkbData = response.zkb;
            delete response.zkb;
            let killmailData = response;
            let systemData = null;

            // check if killmailData is relevant (belongs to any system on any map
            let systemsData = this.getWsRelevantSystemsFromMaps();
            if(Object.keys(systemsData).map(systemId => parseInt(systemId)).includes(killmailData.solar_system_id)){
                // system is on map! -> cache
                systemData = BaseModule.Util.getObjVal(systemsData, String(killmailData.solar_system_id));
                let cacheKey = SystemKillboardModule.getCacheKey('killmail', killmailData.killmail_id);
                SystemKillboardModule.getCache('killmail').set(cacheKey, {
                    zkb: zkbData,
                    killmailData: killmailData,
                    systemData: systemData
                });
            }

            return [zkbData, killmailData];
        }

        /**
         * subscribe instance of Killboard module to WebSocket
         * @param module
         */
        static unsubscribeFromWS(module){
            SystemKillboardModule.wsSubscribtions = SystemKillboardModule.wsSubscribtions.filter(subscriber => subscriber !== module);
            // stop polling when last subscriber leaves
            if(!SystemKillboardModule.wsSubscribtions.length && SystemKillboardModule.pollActive){
                SystemKillboardModule.stopPoller();
            }
        }

        /**
         * unsubscribe instance of Killboard module to WebSocket
         * @param module
         */
        static subscribeToWS(module){
            if(
                !SystemKillboardModule.wsSubscribtions.includes(module)  &&
                module instanceof SystemKillboardModule
            ){
                SystemKillboardModule.wsSubscribtions.push(module);
            }
        }

        /**
         * look up EVE system name by CCP systemId via ESI
         * results are cached permanently (system names never change)
         * @param systemId
         * @returns {Promise<string|null>}
         */
        static async getSystemName(systemId){
            if(SystemKillboardModule.systemNameCache.has(systemId)){
                return SystemKillboardModule.systemNameCache.get(systemId);
            }
            try {
                let resp = await fetch(`https://esi.evetech.net/latest/universe/systems/${systemId}/`);
                SystemKillboardModule.reportEsiLimits(resp);
                if(resp.ok){
                    let data = await resp.json();
                    let name = data.name || null;
                    SystemKillboardModule.systemNameCache.set(systemId, name);
                    return name;
                }
            } catch(e) { /* ignore — system ID fallback used in template */ }
            return null;
        }

        /**
         * publish the ESI rate limit headers of a response we made anyway, the header shows them
         * @param response
         */
        static reportEsiLimits(response){
            let num = name => {
                let value = parseInt(response.headers.get(name));
                return isNaN(value) ? null : value;
            };
            let remaining = num('X-Ratelimit-Remaining');
            let limit = num('X-Ratelimit-Limit');
            let errorRemaining = num('X-Esi-Error-Limit-Remain');
            let pausedUntil = response.status === 429 ? Date.now() + (num('Retry-After') || 60) * 1000 : 0;

            let detail = {group: response.headers.get('X-Ratelimit-Group') || 'ESI', pausedUntil: pausedUntil};
            if(remaining !== null){
                Object.assign(detail, {text: remaining + (limit ? '/' + limit : ''), ratio: limit ? remaining / limit : (remaining > 0 ? 1 : 0)});
            }else if(errorRemaining !== null){
                // the error budget of ESI is 100
                Object.assign(detail, {text: errorRemaining + '/100 errors', ratio: errorRemaining / 100});
            }else if(pausedUntil){
                Object.assign(detail, {text: 'rate limited', ratio: 0});
            }else{
                return;
            }
            document.dispatchEvent(new CustomEvent('pf:esiLimits', {detail: detail}));
        }

        static getExcludedSystems(mapId){
            try {
                return JSON.parse(localStorage.getItem(`pf_kb_exclude_${mapId}`) || '[]');
            } catch(e) { return []; }
        }

        static setExcludedSystems(mapId, systems){
            localStorage.setItem(`pf_kb_exclude_${mapId}`, JSON.stringify(systems));
        }

        static toggleExcludedSystem(mapId, systemId, name){
            let excluded = SystemKillboardModule.getExcludedSystems(mapId);
            let idx = excluded.findIndex(s => s.systemId === systemId);
            if(idx >= 0){
                excluded.splice(idx, 1);
            } else {
                excluded.push({systemId, name});
            }
            SystemKillboardModule.setExcludedSystems(mapId, excluded);
        }

        /**
         * adapt R2Z2 response to the flat format expected by cacheWsResponse/onWsMessage
         * R2Z2 wraps killmail fields inside 'esi'; old WS sent them at root level
         * @param r2z2Data
         * @returns {Object}
         */
        static adaptR2z2Response(r2z2Data){
            return Object.assign({}, r2z2Data.esi, {zkb: r2z2Data.zkb});
        }

        /**
         * stop the R2Z2 polling loop
         */
        static stopPoller(){
            SystemKillboardModule.pollActive = false;
            if(SystemKillboardModule.pollTimer){
                clearTimeout(SystemKillboardModule.pollTimer);
                SystemKillboardModule.pollTimer = null;
            }
            SystemKillboardModule.wsStatus = 4;
            SystemKillboardModule.wsSubscribtions.forEach(s => s.updateWsStatus());
        }

        /**
         * single iteration of the R2Z2 poll loop
         */
        static async pollNext(){
            if(!SystemKillboardModule.pollActive || !SystemKillboardModule.wsSubscribtions.length){
                SystemKillboardModule.stopPoller();
                return;
            }

            // prevent concurrent executions (e.g. from accumulated visibilitychange listeners)
            if(SystemKillboardModule.pollInFlight){
                return;
            }

            // pause when tab is hidden; resume via visibilitychange (register at most one listener)
            if(document.hidden){
                if(!SystemKillboardModule.pollVisibilityListening){
                    SystemKillboardModule.pollVisibilityListening = true;
                    let resume = async () => {
                        document.removeEventListener('visibilitychange', resume);
                        SystemKillboardModule.pollVisibilityListening = false;
                        if(SystemKillboardModule.pollActive){
                            try {
                                const sc = new AbortController();
                                const stid = setTimeout(() => sc.abort(), 10000);
                                let seqResp = await fetch('/api/Killboard/sequence', {headers: {'X-Requested-With': 'XMLHttpRequest'}, signal: sc.signal});
                                clearTimeout(stid);
                                if(seqResp.ok){
                                    let seqData = await seqResp.json();
                                    SystemKillboardModule.pollSequenceId = seqData.sequence;
                                }
                            } catch(e) { /* fall through with old sequence */ }
                            SystemKillboardModule.pollNext();
                        }
                    };
                    document.addEventListener('visibilitychange', resume);
                }
                return;
            }

            SystemKillboardModule.pollInFlight = true;
            let seqId = SystemKillboardModule.pollSequenceId;
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 20000);

            try {
                let resp = await fetch(`/api/Killboard/r2z2/${seqId}`, {
                    headers: {'X-Requested-With': 'XMLHttpRequest'},
                    signal: controller.signal
                });
                clearTimeout(timeoutId);

                if(resp.status === 204){
                    // caught up — check if sequence is stale (gap in stream)
                    SystemKillboardModule.pollConsecutive404s = (SystemKillboardModule.pollConsecutive404s || 0) + 1;
                    if(SystemKillboardModule.pollConsecutive404s >= 5){
                        // resync to current head in case of a sequence gap
                        SystemKillboardModule.pollConsecutive404s = 0;
                        const sc = new AbortController();
                        const stid = setTimeout(() => sc.abort(), 10000);
                        try {
                            let seqResp = await fetch('/api/Killboard/sequence', {headers: {'X-Requested-With': 'XMLHttpRequest'}, signal: sc.signal});
                            if(seqResp.ok){
                                let seqData = await seqResp.json();
                                if(seqData.sequence > SystemKillboardModule.pollSequenceId){
                                    SystemKillboardModule.pollSequenceId = seqData.sequence;
                                }
                            }
                        } finally { clearTimeout(stid); }
                    }
                    SystemKillboardModule.pollInFlight = false;
                    SystemKillboardModule.pollTimer = setTimeout(() => SystemKillboardModule.pollNext(), 10000);
                    return;
                }

                if(!resp.ok){
                    throw new Error(`R2Z2 ${resp.status}`);
                }

                SystemKillboardModule.pollConsecutive404s = 0;
                SystemKillboardModule.pollConsecutiveErrors = 0;
                let r2z2Data = await resp.json();
                let adapted = SystemKillboardModule.adaptR2z2Response(r2z2Data);
                let [zkbData, killmailData] = SystemKillboardModule.cacheWsResponse(adapted);
                SystemKillboardModule.wsSubscribtions.forEach(subscriber => subscriber.onWsMessage(zkbData, killmailData));

                SystemKillboardModule.pollSequenceId = seqId + 1;

                // small delay to stay well within 20 req/s rate limit
                SystemKillboardModule.pollInFlight = false;
                SystemKillboardModule.pollTimer = setTimeout(() => SystemKillboardModule.pollNext(), 100);

            } catch(e) {
                clearTimeout(timeoutId);
                // suppress expected aborts from page unload or stopPoller()
                if(e.name === 'AbortError' && !SystemKillboardModule.pollActive){
                    SystemKillboardModule.pollInFlight = false;
                    return;
                }
                console.error(`R2Z2 poll error seq=${seqId} type=${e.name}`, e);
                SystemKillboardModule.pollInFlight = false;
                SystemKillboardModule.wsStatus = 3;
                SystemKillboardModule.wsSubscribtions.forEach(s => s.updateWsStatus());

                SystemKillboardModule.pollConsecutiveErrors = (SystemKillboardModule.pollConsecutiveErrors || 0) + 1;

                // after 3 consecutive failures, resync sequence before retrying
                if(SystemKillboardModule.pollConsecutiveErrors >= 3){
                    SystemKillboardModule.pollConsecutiveErrors = 0;
                    try {
                        const sc = new AbortController();
                        const stid = setTimeout(() => sc.abort(), 10000);
                        let seqResp = await fetch('/api/Killboard/sequence', {headers: {'X-Requested-With': 'XMLHttpRequest'}, signal: sc.signal});
                        clearTimeout(stid);
                        if(seqResp.ok){
                            let seqData = await seqResp.json();
                            if(seqData.sequence > SystemKillboardModule.pollSequenceId){
                                SystemKillboardModule.pollSequenceId = seqData.sequence;
                            }
                        }
                    } catch(_) { /* will retry on next poll */ }
                }

                // exponential backoff: 10s → 20s → 40s → 60s max
                let errCount = Math.min(SystemKillboardModule.pollConsecutiveErrors, 3);
                let delay = Math.min(60000, 10000 * Math.pow(2, errCount));
                SystemKillboardModule.pollTimer = setTimeout(() => {
                    SystemKillboardModule.wsStatus = 2;
                    SystemKillboardModule.wsSubscribtions.forEach(s => s.updateWsStatus());
                    SystemKillboardModule.pollNext();
                }, delay);
            }
        }

        /**
         * initialise R2Z2 polling — fetches current head sequence then starts poll loop
         */
        static async initPoller(){
            if(SystemKillboardModule.pollActive){
                return;
            }

            SystemKillboardModule.pollActive = true;
            SystemKillboardModule.wsStatus = 1;
            SystemKillboardModule.wsSubscribtions.forEach(s => s.updateWsStatus());

            try {
                const sc = new AbortController();
                const stid = setTimeout(() => sc.abort(), 10000);
                let seqResp = await fetch('/api/Killboard/sequence', {headers: {'X-Requested-With': 'XMLHttpRequest'}, signal: sc.signal});
                clearTimeout(stid);
                if(!seqResp.ok){
                    throw new Error(`sequence.json: ${seqResp.status}`);
                }
                let seqData = await seqResp.json();
                SystemKillboardModule.pollSequenceId = seqData.sequence;
                SystemKillboardModule.wsStatus = 2;
                SystemKillboardModule.wsSubscribtions.forEach(s => s.updateWsStatus());
                SystemKillboardModule.pollNext();
            } catch(e) {
                console.error('R2Z2 init failed', e);
                SystemKillboardModule.pollActive = false;
                SystemKillboardModule.wsStatus = 3;
                SystemKillboardModule.wsSubscribtions.forEach(s => s.updateWsStatus());
                // retry after 30s
                SystemKillboardModule.pollTimer = setTimeout(() => SystemKillboardModule.initPoller(), 30000);
            }
        }

        /**
         * get cache key
         * @param type
         * @param objId
         * @returns {string}
         */
        static getCacheKey(type, objId){
            if(
                typeof type === 'string' && type.length &&
                parseInt(objId)
            ){
                return `${type}_${objId}`;
            }
            throw new TypeError('Invalid cache key types');
        }
    };

    SystemKillboardModule.isPlugin = false;                                     // module is defined as 'plugin'
    SystemKillboardModule.scope = 'system';                                     // module scope controls how module gets updated and what type of data is injected
    SystemKillboardModule.sortArea = 'c';                                       // default sortable area
    SystemKillboardModule.position = 1;                                         // default sort/order position within sortable area
    SystemKillboardModule.label = 'Killboard';                                  // static module label (e.g. description)
    SystemKillboardModule.wsStatus = undefined;
    SystemKillboardModule.wsSubscribtions = [];                                 // static container for all KB module instances (from multiple maps) for WS responses
    SystemKillboardModule.pollActive = false;                                   // whether R2Z2 polling loop is running
    SystemKillboardModule.pollTimer = null;                                     // setTimeout handle for polling loop
    SystemKillboardModule.pollSequenceId = null;                                // current R2Z2 sequence cursor
    SystemKillboardModule.pollConsecutive404s = 0;                              // consecutive 404 count for stale-sequence detection
    SystemKillboardModule.systemNameCache = new Map();                             // permanent cache for EVE system names by systemId (names never change)
    SystemKillboardModule.esiPausedUntil = 0;                                     // no ESI killmail requests until then (429)
    SystemKillboardModule.nameCache = new Map();                                   // character/corporation/alliance names by Id
    setInterval(SystemKillboardModule.refreshAges, 30 * 1000);
    document.addEventListener('pf:toggleKillboardExclude', e => {
        let {mapId, systemId, name} = e.detail;
        SystemKillboardModule.toggleExcludedSystem(mapId, systemId, name);
    });

    SystemKillboardModule.cacheConfig = {
        zkb: {                                                                  // cache for "zKillboard" responses -> short term cache
            ttl: 60 * 3,
            maxSize: 50
        },
        killmail: {                                                             // cache for "Killmail" data -> long term cache
            ttl: 60 * 30,
            maxSize: 500
        }
    };

    SystemKillboardModule.defaultConfig = {
        className: 'pf-system-killboard-module',                                // class for module
        sortTargetAreas: ['a', 'b', 'c'],                                       // sortable areas where module can be dragged into
        headline: 'Killboard',

        // system killboard list
        systemKillboardListClass: 'pf-system-killboard-list',                   // class for a list with kill entries
        systemKillboardListHeadClass: 'pf-system-killboard-list-head',          // class for a list entry headline
        systemKillboardListImgL: 'pf-system-killboard-img-l',                   // class for all large centered img (ship images)
        systemKillboardListImgM: 'pf-system-killboard-img-m',                   // class for all medium centered img (character logos)
        systemKillboardListImgS: 'pf-system-killboard-img-s',                   // class for all small top/bottom img (alliance/corp logos)

        wsStatusWrapperClass: 'pf-system-killboard-wsStatusWrapper',            // class for WebSocket "status" wrapper
        wsStatusClass: 'pf-system-killboard-wsStatus',                          // class for WebSocket "status" headline
        labelRecentKillsClass: 'pf-system-killboard-label-recent',              // class for "recent kills" label

        minCountKills: 5,
        chunkCountKills: 5,
        maxCountKillHistoric: 43,

        maxCountKillsWS: 150
    };

    return SystemKillboardModule;
});