define([
    'module/base'
], (BaseModule) => {
    'use strict';

    /**
     * UtilsModule class
     * -> small personal helpers that run completely in the browser (no server requests)
     *    - live EVE time (UTC) clock
     *    - activity timers (mining, exploration, ...) with laps and an optional goal
     * -> timers are stored in the browser (LocalStore) and keep running across reloads
     * @type {UtilsModule}
     */
    let UtilsModule = class UtilsModule extends BaseModule {
        constructor(config = {}) {
            super(Object.assign({}, new.target.defaultConfig, config));
            this._timers = [];
            this._tickInterval = null;
            this._newCat = 'mining';
            this._cards = new Map();
        }

        // ---- helpers ----------------------------------------------------------------------------------------------

        static pad(n){
            return String(n).padStart(2, '0');
        }

        /**
         * format milliseconds as HH:MM:SS
         * @param ms
         * @returns {string}
         */
        static formatDuration(ms){
            let total = Math.max(0, Math.floor(ms / 1000));
            return [Math.floor(total / 3600), Math.floor((total % 3600) / 60), total % 60].map(n => UtilsModule.pad(n)).join(':');
        }

        /**
         * parse "45", "45m", "1h", "1h30", "1:30" into ms (a bare number means minutes)
         * @param str
         * @returns {number|null}
         */
        static parseDuration(str){
            str = String(str || '').trim().toLowerCase();
            let m;
            if((m = str.match(/^(\d+):(\d{1,2})$/))){
                return (parseInt(m[1], 10) * 60 + parseInt(m[2], 10)) * 60000;
            }
            if((m = str.match(/^(?:(\d+(?:\.\d+)?)\s*h)?\s*(?:(\d+)\s*m?)?$/)) && (m[1] || m[2])){
                return ((parseFloat(m[1] || 0) * 60) + parseInt(m[2] || 0, 10)) * 60000;
            }
            return null;
        }

        /**
         * elapsed time of a timer in ms
         * @param timer
         * @returns {number}
         */
        static elapsed(timer){
            return timer.acc + (timer.startedAt ? Date.now() - timer.startedAt : 0);
        }

        el(tag, cls = '', props = {}){
            return Object.assign(document.createElement(tag), props, cls ? {className: cls} : {});
        }

        iconBtn(icon, title, cls, fn){
            let btnEl = this.el('button', `pf-utils-btn ${cls}`, {type: 'button', title: title});
            btnEl.append(this.newIconElement([icon, 'fa-fw']));
            btnEl.onclick = fn;
            return btnEl;
        }

        // ---- lifecycle --------------------------------------------------------------------------------------------

        render(mapId, systemData){
            this._systemData = systemData;

            let bodyEl = this.el('div', this._config.bodyClassName);

            // clock ----------------------------------------------------------------------------------------------
            let clockEl = this.el('div', 'pf-utils-clock');
            this._clockTimeEl = this.el('div', 'pf-utils-clock-time');
            this._clockDateEl = this.el('div', 'pf-utils-clock-date');
            this._clockLocalEl = this.el('div', 'pf-utils-clock-local');
            let clockLabelEl = this.el('div', 'pf-utils-clock-label');
            clockLabelEl.append(this.newIconElement(['fa-clock', 'fa-fw']), ' EVE time');
            let clockMainEl = this.el('div', 'pf-utils-clock-main');
            clockMainEl.append(clockLabelEl, this._clockTimeEl);
            let clockSideEl = this.el('div', 'pf-utils-clock-side');
            clockSideEl.append(this._clockDateEl, this._clockLocalEl);
            clockEl.append(clockMainEl, clockSideEl);

            this._summaryEl = this.el('div', 'pf-utils-summary');
            this._listEl = this.el('div', 'pf-utils-list');

            // add form -------------------------------------------------------------------------------------------
            let addEl = this.el('div', 'pf-utils-add');
            this._catBtnEls = {};
            let catsEl = this.el('div', 'pf-utils-cats');
            for(let [key, cat] of Object.entries(this._config.categories)){
                let btnEl = this.iconBtn(cat.icon, cat.label, 'pf-utils-cat', () => this.selectCategory(key));
                this._catBtnEls[key] = btnEl;
                catsEl.append(btnEl);
            }
            this._inputEl = this.el('input', 'form-control pf-utils-input', {
                type: 'text',
                placeholder: 'Name a new timer, press Enter',
                maxLength: 30
            });
            this._inputEl.onkeydown = e => {
                if(e.key === 'Enter'){
                    this.addTimer();
                }
            };
            addEl.append(catsEl, this._inputEl, this.iconBtn('fa-plus', 'add timer', 'pf-utils-add-btn', () => this.addTimer()));
            this.selectCategory(this._newCat);

            bodyEl.append(clockEl, this._summaryEl, this._listEl, addEl);
            this.moduleElement.append(bodyEl);
            this.tickClock();
            return this.moduleElement;
        }

        init(){
            super.init();
            this.getLocalStore().getItem('timers').then(timers => {
                this._timers = Array.isArray(timers) ? timers : [];
                this._timers.forEach(t => {
                    t.cat = this._config.categories[t.cat] ? t.cat : 'custom';
                    t.laps = Array.isArray(t.laps) ? t.laps : [];
                });
                this.renderTimers();
                this.startTicking();
            });
        }

        beforeHide(){
            super.beforeHide();
            this.stopTicking();
        }

        beforeDestroy(){
            this.stopTicking();
            super.beforeDestroy();
        }

        // ---- data -------------------------------------------------------------------------------------------------

        save(){
            return this.getLocalStore().setItem('timers', this._timers);
        }

        getTimer(id){
            return this._timers.find(t => t.id === id);
        }

        selectCategory(key){
            this._newCat = key;
            for(let [k, btnEl] of Object.entries(this._catBtnEls)){
                btnEl.classList.toggle('active', k === key);
            }
        }

        addTimer(){
            let label = (this._inputEl.value || '').trim() || this._config.categories[this._newCat].label;
            this._timers.push({
                id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
                label, cat: this._newCat, acc: 0, startedAt: Date.now(), laps: [], goal: null, goalHit: false
            });
            this._inputEl.value = '';
            this.save();
            this.renderTimers();
        }

        toggleTimer(id){
            let timer = this.getTimer(id);
            if(timer){
                if(timer.startedAt){
                    timer.acc = UtilsModule.elapsed(timer);
                    timer.startedAt = null;
                }else{
                    timer.startedAt = Date.now();
                }
                this.save();
                this.renderTimers();
            }
        }

        lapTimer(id){
            let timer = this.getTimer(id);
            if(timer){
                timer.laps.push(UtilsModule.elapsed(timer));
                this.save();
                this.renderTimers();
            }
        }

        resetTimer(id){
            let timer = this.getTimer(id);
            if(timer){
                timer.acc = 0;
                timer.startedAt = timer.startedAt ? Date.now() : null;
                timer.laps = [];
                timer.goalHit = false;
                this.save();
                this.renderTimers();
            }
        }

        removeTimer(id){
            this._timers = this._timers.filter(t => t.id !== id);
            this.save();
            this.renderTimers();
        }

        // ---- rendering --------------------------------------------------------------------------------------------

        renderTimers(){
            if(!this._listEl){
                return;
            }
            this._cards.clear();

            if(!this._timers.length){
                let emptyEl = this.el('div', 'pf-utils-empty');
                emptyEl.append(this.newIconElement(['fa-stopwatch', 'fa-2x']), this.el('div', '', {
                    textContent: 'No timers yet. Pick an activity below and give it a name to start timing.'
                }));
                this._listEl.replaceChildren(emptyEl);
            }else{
                this._listEl.replaceChildren(...this._timers.map(timer => this.newCard(timer)));
            }
            this.tick();
        }

        newCard(timer){
            let cat = this._config.categories[timer.cat];
            let cardEl = this.el('div', 'pf-utils-card');
            cardEl.dataset.cat = timer.cat;
            cardEl.classList.toggle('running', !!timer.startedAt);

            // head: icon, label, remove
            let headEl = this.el('div', 'pf-utils-card-head');
            let iconEl = this.el('span', 'pf-utils-card-icon');
            iconEl.append(this.newIconElement([cat.icon, 'fa-fw']));
            let labelEl = this.el('span', 'pf-utils-card-label', {textContent: timer.label, title: 'click to rename', contentEditable: 'true', spellcheck: false});
            labelEl.onkeydown = e => {
                if(e.key === 'Enter'){
                    e.preventDefault();
                    labelEl.blur();
                }
            };
            labelEl.onblur = () => {
                timer.label = labelEl.textContent.trim().slice(0, 30) || cat.label;
                labelEl.textContent = timer.label;
                this.save();
            };
            headEl.append(iconEl, labelEl, this.iconBtn('fa-times', 'remove timer', 'pf-utils-remove', () => this.removeTimer(timer.id)));

            let timeEl = this.el('div', 'pf-utils-card-time');

            // goal progress bar
            let barEl = this.el('div', 'pf-utils-bar');
            let barFillEl = this.el('div', 'pf-utils-bar-fill');
            barEl.append(barFillEl);

            // controls
            let ctrlEl = this.el('div', 'pf-utils-card-ctrl');
            ctrlEl.append(
                this.iconBtn(timer.startedAt ? 'fa-pause' : 'fa-play', timer.startedAt ? 'pause' : 'start', 'pf-utils-play', () => this.toggleTimer(timer.id)),
                this.iconBtn('fa-flag-checkered', 'lap', 'pf-utils-lap-btn', () => this.lapTimer(timer.id)),
                this.iconBtn('fa-undo', 'reset', 'pf-utils-reset', () => this.resetTimer(timer.id))
            );

            // goal input
            let goalEl = this.el('label', 'pf-utils-field', {title: 'Goal, e.g. 45m, 1h30, 1:30. You get a notification when it is reached'});
            goalEl.append(this.newIconElement(['fa-bullseye', 'fa-fw']));
            let goalInputEl = this.el('input', '', {
                type: 'text',
                placeholder: 'goal, e.g. 45m',
                maxLength: 8,
                value: timer.goal ? UtilsModule.formatDuration(timer.goal).replace(/^00:/, '') : ''
            });
            goalInputEl.onkeydown = e => {
                if(e.key === 'Enter'){
                    goalInputEl.blur();
                }
            };
            goalInputEl.onchange = () => {
                timer.goal = UtilsModule.parseDuration(goalInputEl.value);
                timer.goalHit = false;
                this.save();
                this.tick();
            };
            goalEl.append(goalInputEl);

            // laps (newest first)
            let lapsEl = this.el('div', 'pf-utils-laps');
            let offset = Math.max(0, timer.laps.length - this._config.maxLapsShown);
            timer.laps.slice(offset).forEach((total, i) => {
                let idx = offset + i;
                let lapEl = this.el('div', 'pf-utils-lap');
                lapEl.append(
                    this.el('span', '', {textContent: `#${idx + 1}`}),
                    this.el('span', '', {textContent: `+${UtilsModule.formatDuration(total - (idx > 0 ? timer.laps[idx - 1] : 0))}`}),
                    this.el('span', '', {textContent: UtilsModule.formatDuration(total)})
                );
                lapsEl.prepend(lapEl);
            });

            cardEl.append(headEl, timeEl, barEl, ctrlEl, goalEl);
            if(timer.laps.length){
                cardEl.append(lapsEl);
            }
            this._cards.set(timer.id, {cardEl, timeEl, barEl, barFillEl});
            return cardEl;
        }

        // ---- ticking ----------------------------------------------------------------------------------------------

        tickClock(){
            let now = new Date();
            this._clockTimeEl.textContent = [now.getUTCHours(), now.getUTCMinutes(), now.getUTCSeconds()].map(n => UtilsModule.pad(n)).join(':');
            this._clockDateEl.textContent = `${now.getUTCFullYear()}.${UtilsModule.pad(now.getUTCMonth() + 1)}.${UtilsModule.pad(now.getUTCDate())}`;
            this._clockLocalEl.textContent = `local ${now.toLocaleTimeString('en-GB')}`;
        }

        /**
         * update only the displayed values (no DOM rebuild)
         */
        tick(){
            let running = 0;
            let total = 0;
            for(let timer of this._timers){
                let elapsed = UtilsModule.elapsed(timer);
                total += elapsed;
                running += timer.startedAt ? 1 : 0;

                let refs = this._cards.get(timer.id);
                if(!refs){
                    continue;
                }
                refs.timeEl.textContent = UtilsModule.formatDuration(elapsed);
                refs.barEl.classList.toggle('active', !!timer.goal);
                if(timer.goal){
                    refs.barFillEl.style.width = `${(Math.min(1, elapsed / timer.goal) * 100).toFixed(1)}%`;
                    let done = elapsed >= timer.goal;
                    refs.cardEl.classList.toggle('goal-reached', done);
                    if(done && !timer.goalHit){
                        timer.goalHit = true;
                        this.save();
                        this.showNotify({title: 'Timer goal reached', text: timer.label, type: 'success'});
                    }
                }else{
                    refs.cardEl.classList.remove('goal-reached');
                }
            }

            this._summaryEl.textContent = '';
            if(this._timers.length){
                this._summaryEl.append(
                    this.newIconElement(['fa-hourglass-half', 'fa-fw']),
                    ` ${running} running · ${UtilsModule.formatDuration(total)} tracked in total`
                );
            }
        }

        startTicking(){
            this.stopTicking();
            this._tickInterval = setInterval(() => {
                this.tickClock();
                this.tick();
            }, 500);
        }

        stopTicking(){
            if(this._tickInterval){
                clearInterval(this._tickInterval);
                this._tickInterval = null;
            }
        }
    };

    UtilsModule.isPlugin = true;                            // module is defined as 'plugin'
    UtilsModule.scope = 'system';                           // module scope controls how module gets updated and what type of data is injected
    UtilsModule.sortArea = 'a';                             // default sortable area
    UtilsModule.position = 20;                              // default sort/order position within sortable area
    UtilsModule.label = 'Utils';                            // static module label (e.g. description)

    UtilsModule.defaultConfig = {
        className: 'pf-system-utils-module',                // class for module
        sortTargetAreas: ['a', 'b', 'c'],                   // sortable areas where module can be dragged into
        headline: 'Utils',

        maxLapsShown: 3,
        categories: {
            mining:      {label: 'Mining',      icon: 'fa-gem'},
            exploration: {label: 'Exploration', icon: 'fa-satellite-dish'},
            combat:      {label: 'Combat',      icon: 'fa-crosshairs'},
            hauling:     {label: 'Hauling',     icon: 'fa-truck'},
            custom:      {label: 'Timer',       icon: 'fa-stopwatch'}
        }
    };

    return UtilsModule;
});
