define([
    'module/base'
], (BaseModule) => {
    'use strict';

    /**
     * UtilsModule class
     * -> small personal helpers that run completely in the browser (no server requests)
     *    - live EVE time (UTC) clock
     *    - activity timers (mining, exploration, ...) with laps
     *    - countdowns with quick buttons (e.g. earliest rat spawn in a ghost / gas site)
     * -> timers are stored in the browser (LocalStore) and keep running across reloads
     * @type {UtilsModule}
     */
    let UtilsModule = class UtilsModule extends BaseModule {
        constructor(config = {}) {
            super(Object.assign({}, new.target.defaultConfig, config));
            this._timers = [];
            this._tickInterval = null;
            this._timeEls = new Map();
            this._countdowns = [];
            this._countdownEls = new Map();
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
         * format a lap/split like a stopwatch: M:SS.cc (H:MM:SS.cc from one hour)
         * @param ms
         * @param withCs   false: no centiseconds (for running values)
         * @returns {string}
         */
        static formatLap(ms, withCs = true){
            let cs = Math.floor(Math.max(0, ms) / 10);
            let c = cs % 100;
            let total = Math.floor(cs / 100);
            let sec = total % 60;
            let min = Math.floor(total / 60) % 60;
            let h = Math.floor(total / 3600);
            let base = h ? `${h}:${UtilsModule.pad(min)}:${UtilsModule.pad(sec)}` : `${min}:${UtilsModule.pad(sec)}`;
            return withCs ? `${base}.${UtilsModule.pad(c)}` : base;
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

        // ---- lifecycle --------------------------------------------------------------------------------------------

        render(mapId){
            let bodyEl = this.el('div', `${this._config.bodyClassName} grid`);

            // clock section ----------------------------------------------------------------------------------------
            let clockAreaEl = this.el('div', 'pf-dynamic-area');
            this._clockTimeEl = this.el('div', 'pf-utils-clock-time');
            this._clockMetaEl = this.el('div', 'pf-utils-clock-meta');
            this._countdownBtnsEl = this.el('div', 'pf-utils-cd-buttons');
            for(let preset of this._config.countdownPresets){
                let btnEl = this.el('button', 'btn btn-default btn-xs pf-utils-cd-btn', {
                    type: 'button',
                    title: `start a ${UtilsModule.formatDuration(preset.seconds * 1000)} countdown`
                });
                btnEl.append(this.newIconElement([preset.icon, 'fa-fw']), this.el('span', '', {textContent: preset.label}));
                btnEl.onclick = () => this.addCountdown(preset.label, preset.icon, preset.seconds * 1000);
                this._countdownBtnsEl.append(btnEl);
            }
            this._cdMinutesEl = this.el('input', 'form-control input-sm', {
                type: 'text', maxLength: 10, placeholder: 'mm:ss', title: 'custom countdown: 1:30 = 1 min 30 s, 90s, 2m30s, or just minutes (5)'
            });
            this.isolateKeys(this._cdMinutesEl);
            this._cdMinutesEl.onkeydown = e => {
                if(e.key === 'Enter'){
                    this.addCustomCountdown();
                }
            };
            let cdCustomEl = this.el('div', 'pf-utils-cd-custom');
            cdCustomEl.append(this._cdMinutesEl, this.actionIcon('fa-plus', 'start countdown', () => this.addCustomCountdown()));
            this._countdownBtnsEl.append(cdCustomEl);
            this._cdListEl = this.el('div', 'pf-utils-cd-list');
            clockAreaEl.append(
                this.newHeadlineElement('EVE time'), this._clockTimeEl, this._clockMetaEl,
                this._countdownBtnsEl, this._cdListEl
            );

            // timers section ---------------------------------------------------------------------------------------
            let timerAreaEl = this.el('div', 'pf-dynamic-area');
            this._listEl = this.el('div', 'pf-utils-timers');

            let addEl = this.el('div', 'pf-utils-add');
            this._cat = 'mining';
            this._pickerEl = this.el('div', 'pf-utils-picker');
            this._pickerBtnEl = this.el('div', 'pf-utils-picker-btn form-control input-sm', {title: 'Activity icon'});
            this._pickerBtnEl.onclick = e => {
                e.stopPropagation();
                this._pickerEl.classList.toggle('open');
            };
            let menuEl = this.el('div', 'pf-utils-picker-menu');
            for(let [key, cat] of Object.entries(this._config.categories)){
                let optEl = this.el('span', 'pf-utils-picker-opt', {title: cat.label});
                optEl.append(this.newIconElement([cat.icon, 'fa-fw']));
                optEl.onclick = () => this.selectCategory(key);
                menuEl.append(optEl);
            }
            this._pickerEl.append(this._pickerBtnEl, menuEl);
            this._closePicker = () => this._pickerEl.classList.remove('open');
            document.addEventListener('click', this._closePicker);
            this.selectCategory(this._cat);
            this._inputEl = this.el('input', 'form-control input-sm', {
                type: 'text',
                placeholder: 'Name, then Enter to start',
                maxLength: this._config.maxTitleLength
            });
            this.isolateKeys(this._inputEl);
            this._inputEl.onkeydown = e => {
                if(e.key === 'Enter'){
                    this.addTimer();
                }
            };
            let addIconEl = this.newIconElement(['fa-plus', 'fa-fw', 'pf-module-icon-button']);
            addIconEl.title = 'start timer';
            addIconEl.style.alignSelf = 'center';
            addIconEl.onclick = () => this.addTimer();
            addEl.append(this._pickerEl, this._inputEl, addIconEl);

            this._summaryEl = this.el('span', 'pf-utils-summary');
            let toolbarEl = this.newHeadlineToolbarElement();
            toolbarEl.append(this._summaryEl);
            let headlineEl = this.newHeadlineElement('Timers');
            headlineEl.append(toolbarEl);
            timerAreaEl.append(headlineEl, this._listEl, addEl);

            bodyEl.append(clockAreaEl, timerAreaEl);
            this.moduleElement.append(bodyEl);
            this.tickClock();
            return this.moduleElement;
        }

        init(){
            super.init();
            this.getLocalStore().getItem('moduleCollapsed').then(collapsed => this.setModuleCollapsed(!!collapsed));
            this.getLocalStore().getItem('timers').then(timers => {
                this._timers = Array.isArray(timers) ? timers : [];
                this._timers.forEach(t => {
                    t.cat = this._config.categories[t.cat] ? t.cat : 'custom';
                    t.laps = Array.isArray(t.laps) ? t.laps : [];
                    t.lapNames = Array.isArray(t.lapNames) ? t.lapNames : [];
                    t.notes = typeof t.notes === 'string' ? t.notes : '';
                    t.saved = !!t.saved;
                    t.collapsed = !!t.collapsed;
                });
                this.renderTimers();
                this.startTicking();
            });
            this.getLocalStore().getItem('countdowns').then(countdowns => {
                this._countdowns = Array.isArray(countdowns) ? countdowns.filter(c => c && c.endsAt) : [];
                // countdowns that ran out while the page was closed are shown as finished (and stay silent)
                this._countdowns.forEach(c => c.alerted = c.alerted || c.endsAt <= Date.now());
                this.renderCountdowns();
            });
        }

        beforeHide(){
            super.beforeHide();
            this.stopTicking();
        }

        beforeDestroy(){
            this.stopTicking();
            document.removeEventListener('click', this._closePicker);
            super.beforeDestroy();
        }

        newHeaderElement(text){
            let headEl = super.newHeaderElement(text);
            let toolbarEl = this.newHeadlineToolbarElement();
            this._collapseEl = this.actionIcon('fa-chevron-up', 'collapse', () => {
                let collapsed = !this.moduleElement.classList.contains('pf-utils-collapsed');
                this.setModuleCollapsed(collapsed);
                this.getLocalStore().setItem('moduleCollapsed', collapsed);
            });
            toolbarEl.append(this._collapseEl);
            headEl.append(toolbarEl);
            return headEl;
        }

        // only hides the body: timers and countdowns keep ticking (and beeping)
        setModuleCollapsed(collapsed){
            this.moduleElement.classList.toggle('pf-utils-collapsed', collapsed);
            this._collapseEl.classList.toggle('fa-chevron-up', !collapsed);
            this._collapseEl.classList.toggle('fa-chevron-down', collapsed);
            this._collapseEl.title = collapsed ? 'expand' : 'collapse';
        }

        // ---- countdowns -------------------------------------------------------------------------------------------

        saveCountdowns(){
            return this.getLocalStore().setItem('countdowns', this._countdowns);
        }

        addCountdown(label, icon, ms){
            this._countdowns.push({
                id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
                label: label, icon: icon, endsAt: Date.now() + ms, alerted: false
            });
            this.saveCountdowns();
            this.renderCountdowns();
        }

        /**
         * parse a typed duration to ms: "1:30" (m:ss), "1:02:03" (h:mm:ss), "90s", "2m30s", "1h", or plain minutes ("5")
         * @param text
         * @returns {number} 0 if invalid
         */
        static parseDuration(text){
            text = (text || '').trim().toLowerCase().replace(/\s+/g, '');
            let seconds = 0;
            let m;
            if((m = text.match(/^(\d+):(\d{1,2})(?::(\d{1,2}))?$/))){
                seconds = m[3] !== undefined ? (+m[1] * 3600 + +m[2] * 60 + +m[3]) : (+m[1] * 60 + +m[2]);
            }else if((m = text.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/)) && text){
                seconds = (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0);
            }else if(/^\d+$/.test(text)){
                seconds = +text * 60;
            }
            return seconds > 0 && seconds <= 36000 ? seconds * 1000 : 0;
        }

        addCustomCountdown(){
            let ms = UtilsModule.parseDuration(this._cdMinutesEl.value);
            if(ms){
                this.addCountdown(UtilsModule.formatDuration(ms), 'fa-stopwatch', ms);
                this._cdMinutesEl.value = '';
            }else{
                this._cdMinutesEl.classList.add('pf-utils-invalid');
                setTimeout(() => this._cdMinutesEl.classList.remove('pf-utils-invalid'), 800);
            }
        }

        removeCountdown(countdown){
            this._countdowns = this._countdowns.filter(c => c !== countdown);
            this.saveCountdowns();
            this.renderCountdowns();
        }

        /**
         * short double beep when a countdown ends (browsers may block audio before the first user interaction)
         */
        beep(){
            try{
                let ctx = new (window.AudioContext || window.webkitAudioContext)();
                [0, 0.25].forEach(offset => {
                    let osc = ctx.createOscillator();
                    let gain = ctx.createGain();
                    osc.frequency.value = 880;
                    gain.gain.value = 0.15;
                    osc.connect(gain);
                    gain.connect(ctx.destination);
                    osc.start(ctx.currentTime + offset);
                    osc.stop(ctx.currentTime + offset + 0.15);
                });
                setTimeout(() => ctx.close(), 1000);
            }catch(e){
                // audio not available
            }
        }

        renderCountdowns(){
            if(!this._cdListEl){
                return;
            }
            this._countdownEls = new Map();
            let rows = this._countdowns.map(countdown => {
                let rowEl = this.el('div', 'pf-utils-cd-row');
                let timeEl = this.el('span', 'pf-utils-cd-time');
                this._countdownEls.set(countdown.id, {rowEl, timeEl});
                rowEl.append(
                    this.newIconElement([countdown.icon || 'fa-stopwatch', 'fa-fw']),
                    this.el('span', 'pf-utils-cd-label', {textContent: countdown.label}),
                    timeEl,
                    this.actionIcon('fa-times', 'remove', () => this.removeCountdown(countdown))
                );
                return rowEl;
            });
            this._cdListEl.replaceChildren(...rows);
            this.tickCountdowns();
        }

        tickCountdowns(){
            let changed = false;
            for(let countdown of this._countdowns){
                let left = countdown.endsAt - Date.now();
                let els = this._countdownEls.get(countdown.id);
                if(els){
                    els.timeEl.textContent = left > 0 ? UtilsModule.formatDuration(Math.ceil(left / 1000) * 1000) : 'done';
                    els.rowEl.classList.toggle('done', left <= 0);
                }
                if(left <= 0 && !countdown.alerted){
                    countdown.alerted = true;
                    changed = true;
                    this.beep();
                }
            }
            if(changed){
                this.saveCountdowns();
            }
        }

        // ---- data -------------------------------------------------------------------------------------------------

        save(){
            return this.getLocalStore().setItem('timers', this._timers);
        }

        getTimer(id){
            return this._timers.find(t => t.id === id);
        }

        selectCategory(key){
            this._cat = key;
            this._pickerBtnEl.replaceChildren(
                this.newIconElement([this._config.categories[key].icon, 'fa-fw']),
                this.newIconElement(['fa-caret-down', 'pf-utils-picker-caret'])
            );
            this._closePicker();
        }

        addTimer(){
            let cat = this._cat;
            this._timers.push({
                id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
                label: (this._inputEl.value || '').trim() || this._config.categories[cat].label,
                cat: cat, acc: 0, startedAt: Date.now(), laps: [], lapNames: [], notes: '', saved: false, collapsed: false
            });
            this._inputEl.value = '';
            this.save();
            this.renderTimers();
        }

        toggleTimer(timer){
            if(timer.startedAt){
                timer.acc = UtilsModule.elapsed(timer);
                timer.startedAt = null;
            }else{
                timer.startedAt = Date.now();
            }
            this.save();
            this.renderTimers();
        }

        lapTimer(timer){
            timer.laps.push(UtilsModule.elapsed(timer));
            timer.lapNames.push('');
            this.save();
            this.renderTimers();
        }

        // remove one lap: the other totals stay, its split time is merged into the following lap
        deleteLap(timer, idx){
            timer.laps.splice(idx, 1);
            timer.lapNames.splice(idx, 1);
            this.save();
            this.renderTimers();
        }

        // save: stop the timer and keep it as a finished record (control buttons hidden)
        saveTimer(timer){
            if(timer.startedAt){
                timer.acc = UtilsModule.elapsed(timer);
                timer.startedAt = null;
            }
            timer.saved = true;
            this.save();
            this.renderTimers();
        }

        reopenTimer(timer){
            timer.saved = false;
            this.save();
            this.renderTimers();
        }

        toggleCollapse(timer){
            timer.collapsed = !timer.collapsed;
            this.save();
            this.renderTimers();
        }

        resetTimer(timer){
            timer.acc = 0;
            timer.startedAt = timer.startedAt ? Date.now() : null;
            timer.laps = [];
            timer.lapNames = [];
            this.save();
            this.renderTimers();
        }

        removeTimer(timer){
            if(timer.saved){
                return;
            }
            this._timers = this._timers.filter(t => t !== timer);
            this.save();
            this.renderTimers();
        }

        // ---- rendering --------------------------------------------------------------------------------------------

        /**
         * keep keystrokes inside an input (Pathfinder/page shortcuts must not swallow them)
         * @param el
         */
        isolateKeys(el){
            for(let type of ['keydown', 'keyup', 'keypress']){
                el.addEventListener(type, e => e.stopPropagation());
            }
        }

        /**
         * name display (button-like) that switches to an input on click
         * @param cellEl
         * @param value
         * @param emptyText   shown (muted) when value is empty
         * @param onSave      (newValue) => void ; returns the value to display
         * @param maxLength
         * @param multiline   textarea (Enter = new line is Shift+Enter, Enter saves) and line breaks kept in the display
         */
        renderEditableName(cellEl, value, emptyText, onSave, maxLength = 30, multiline = false){
            let showDisplay = current => {
                let btnEl = this.el('span', `pf-utils-name-btn${current ? '' : ' empty'}${multiline ? ' multiline' : ''}`, {title: 'click to edit'});
                btnEl.append(this.el('span', 'pf-utils-name-text', {textContent: current || emptyText}), this.newIconElement(['fa-pen', 'fa-fw']));
                btnEl.onclick = () => showEdit(current);
                cellEl.replaceChildren(btnEl);
            };
            let showEdit = current => {
                let inputEl = multiline ?
                    this.el('textarea', 'form-control input-sm pf-utils-name-input', {rows: 3, value: current, maxLength: maxLength, placeholder: emptyText}) :
                    this.el('input', 'form-control input-sm pf-utils-name-input', {type: 'text', value: current, maxLength: maxLength, placeholder: emptyText});
                this.isolateKeys(inputEl);
                let done = false;
                let finish = commit => {
                    if(done){
                        return;
                    }
                    done = true;
                    showDisplay(commit ? onSave(inputEl.value.trim()) : current);
                };
                inputEl.onkeydown = e => {
                    if(e.key === 'Enter' && !(multiline && e.shiftKey)){
                        e.preventDefault();
                        finish(true);
                    }else if(e.key === 'Escape'){
                        finish(false);
                    }
                };
                inputEl.onblur = () => finish(true);
                cellEl.replaceChildren(inputEl);
                inputEl.focus();
                inputEl.select();
            };
            showDisplay(value);
        }

        actionIcon(icon, title, fn, cls = ''){
            let iconEl = this.newIconElement([icon, 'fa-fw', 'pf-module-icon-button'].concat(cls ? [cls] : []));
            iconEl.title = title;
            iconEl.onclick = fn;
            return iconEl;
        }

        renderTimers(){
            if(!this._listEl){
                return;
            }
            this._timeEls = new Map();

            if(!this._timers.length){
                this._listEl.replaceChildren(this.el('div', 'pf-utils-empty', {textContent: 'No timers yet. Pick an activity below and press Enter to start one.'}));
                this.tick();
                return;
            }

            let blocks = this._timers.map(timer => this.renderTimer(timer));
            this._listEl.replaceChildren(...blocks);
            this.tick();
        }

        /**
         * one timer block: [icon title buttons] / times / laps / notes
         * @param timer
         * @returns {HTMLElement}
         */
        renderTimer(timer){
            let cat = this._config.categories[timer.cat];
            let blockEl = this.el('div', `pf-utils-timer${timer.saved ? ' saved' : ''}${timer.collapsed ? ' collapsed' : ''}`);

            // header: icon, title (wraps, can be long), buttons
            let headEl = this.el('div', 'pf-utils-timer-head');
            let iconEl = this.el('span', 'pf-utils-timer-icon');
            iconEl.append(this.newIconElement([cat.icon, 'fa-fw']));
            let nameEl = this.el('div', 'pf-utils-timer-name');
            this.renderEditableName(nameEl, timer.label, cat.label, value => {
                timer.label = value || cat.label;
                this.save();
                return timer.label;
            }, this._config.maxTitleLength);

            let actionsEl = this.el('div', 'pf-utils-timer-actions');
            if(!timer.saved){
                actionsEl.append(
                    this.actionIcon('fa-flag', 'lap', () => this.lapTimer(timer), 'pf-utils-lap-btn'),
                    this.actionIcon(timer.startedAt ? 'fa-pause' : 'fa-play', timer.startedAt ? 'pause' : 'start', () => this.toggleTimer(timer)),
                    this.actionIcon('fa-undo', 'reset', () => this.resetTimer(timer)),
                    this.actionIcon('fa-lock', 'lock: stop and keep as a finished record', () => this.saveTimer(timer))
                );
            }else{
                actionsEl.append(this.actionIcon('fa-lock-open', 'reopen (show the buttons again)', () => this.reopenTimer(timer)));
            }
            actionsEl.append(
                this.actionIcon(timer.collapsed ? 'fa-chevron-down' : 'fa-chevron-up', timer.collapsed ? 'expand' : 'collapse', () => this.toggleCollapse(timer))
            );
            // locked timers can not be removed (reopen first)
            if(!timer.saved){
                actionsEl.append(this.actionIcon('fa-times', 'remove', () => this.removeTimer(timer)));
            }

            // times below title and buttons
            let timeEl = this.el('div', 'pf-utils-timer-time');
            let totalEl = this.el('span', 'pf-utils-time-total');
            let lapEl = this.el('span', 'pf-utils-time-lap', {title: 'current lap'});
            timeEl.append(totalEl, lapEl);
            this._timeEls.set(timer.id, {timeEl, totalEl, lapEl});

            if(timer.collapsed){
                // collapsed: small times right next to the title
                timeEl.classList.add('small');
                headEl.append(iconEl, nameEl, timeEl, actionsEl);
                blockEl.append(headEl);
            }else{
                headEl.append(iconEl, nameEl, actionsEl);
                blockEl.append(headEl, timeEl);
            }

            if(!timer.collapsed){
                if(timer.laps.length){
                    blockEl.append(this.renderLaps(timer));
                }
                // description / notes at the end
                let notesEl = this.el('div', 'pf-utils-timer-notes');
                this.renderEditableName(notesEl, timer.notes, 'Add notes', value => {
                    timer.notes = value;
                    this.save();
                    return value;
                }, this._config.maxNotesLength, true);
                blockEl.append(notesEl);
            }
            return blockEl;
        }

        // laps (newest first): Lap | Name | Lap time | Total
        // -> name is empty by default and editable, fastest / slowest lap highlighted (3+ laps)
        renderLaps(timer){
            let splits = timer.laps.map((total, idx) => total - (idx > 0 ? timer.laps[idx - 1] : 0));
            let fastest = Math.min(...splits);
            let slowest = Math.max(...splits);
            let offset = Math.max(0, timer.laps.length - this._config.maxLapsShown);

            let lapTableEl = this.el('table', 'pf-utils-laps');
            let headTr = this.el('tr', 'pf-utils-laps-head');
            ['Lap', 'Name', 'Lap time', 'Total', ''].forEach(text => headTr.append(this.el('th', '', {textContent: text})));
            lapTableEl.append(headTr);

            for(let idx = timer.laps.length - 1; idx >= offset; idx--){
                let lapNameTd = this.el('td', 'pf-utils-lap-name');
                this.renderEditableName(lapNameTd, timer.lapNames[idx] || '', 'Add name', value => {
                    timer.lapNames[idx] = value;
                    this.save();
                    return value;
                }, this._config.maxLapNameLength);

                let lapTimeTd = this.el('td', 'pf-utils-lap-time', {textContent: UtilsModule.formatLap(splits[idx])});
                if(splits.length >= 3 && splits[idx] === fastest){
                    lapTimeTd.classList.add('fastest');
                }else if(splits.length >= 3 && splits[idx] === slowest){
                    lapTimeTd.classList.add('slowest');
                }

                let lapDelTd = this.el('td', 'pf-utils-lap-del');
                if(!timer.saved){
                    lapDelTd.append(this.actionIcon('fa-times', 'delete lap', () => this.deleteLap(timer, idx)));
                }

                let lapTr = this.el('tr');
                lapTr.append(
                    this.el('td', 'pf-utils-lap-no', {textContent: `Lap ${idx + 1}`}),
                    lapNameTd,
                    lapTimeTd,
                    this.el('td', 'pf-utils-lap-total', {textContent: UtilsModule.formatLap(timer.laps[idx])}),
                    lapDelTd
                );
                lapTableEl.append(lapTr);
            }
            return lapTableEl;
        }

        // ---- ticking ----------------------------------------------------------------------------------------------

        tickClock(){
            let now = new Date();
            this._clockTimeEl.textContent = [now.getUTCHours(), now.getUTCMinutes(), now.getUTCSeconds()].map(n => UtilsModule.pad(n)).join(':');
            this._clockMetaEl.textContent = `${now.getUTCFullYear()}.${UtilsModule.pad(now.getUTCMonth() + 1)}.${UtilsModule.pad(now.getUTCDate())} · local ${now.toLocaleTimeString('en-GB')}`;
        }

        /**
         * update only the displayed values (no DOM rebuild)
         */
        tick(){
            let running = 0;
            for(let timer of this._timers){
                running += timer.startedAt ? 1 : 0;
                let els = this._timeEls && this._timeEls.get(timer.id);
                if(els){
                    let elapsed = UtilsModule.elapsed(timer);
                    els.totalEl.textContent = UtilsModule.formatDuration(elapsed);
                    els.timeEl.classList.toggle('running', !!timer.startedAt);
                    // current (running) lap: time since the last lap mark
                    els.lapEl.textContent = timer.laps.length ? `L${timer.laps.length + 1} ${UtilsModule.formatLap(elapsed - timer.laps[timer.laps.length - 1], false)}` : '';
                }
            }
            this._summaryEl.textContent = this._timers.length ? `${running} running` : '';
        }

        startTicking(){
            this.stopTicking();
            this._tickInterval = setInterval(() => {
                this.tickClock();
                this.tick();
                this.tickCountdowns();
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
    UtilsModule.scope = 'global';                           // 'global': always shown with the map, no system selection needed
    UtilsModule.sortArea = 'a';                             // default sortable area
    UtilsModule.position = 20;                              // default sort/order position within sortable area
    UtilsModule.label = 'Utils';                            // static module label (e.g. description)

    UtilsModule.defaultConfig = {
        className: 'pf-system-utils-module',                // class for module
        sortTargetAreas: ['a', 'b', 'c'],                   // sortable areas where module can be dragged into
        headline: 'Utils',

        maxLapsShown: 5,
        maxTitleLength: 100,
        maxLapNameLength: 60,
        maxNotesLength: 500,

        // quick countdown buttons (seconds). Only add values that are known in-game timers.
        // Ghost site: shortest hidden timer seen is ~60 s (typically ~2 min), then a visible 30 s countdown
        countdownPresets: [
            {label: 'Ghost site', icon: 'fa-ghost', seconds: 60},
            {label: 'WH gas site', icon: 'fa-cloud', seconds: 15 * 60}     // rats can appear after 15 min
        ],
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
