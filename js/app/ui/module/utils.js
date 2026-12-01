define([
    'module/base'
], (BaseModule) => {
    'use strict';

    /**
     * UtilsModule class
     * -> collection of small personal helpers
     * -> currently: named stopwatches (mining, exploration, ...)
     * -> timers are stored in the browser (LocalStore) and keep running across reloads
     * @type {UtilsModule}
     */
    let UtilsModule = class UtilsModule extends BaseModule {
        constructor(config = {}) {
            super(Object.assign({}, new.target.defaultConfig, config));
            this._timers = [];
            this._tickInterval = null;
        }

        /**
         * format milliseconds as HH:MM:SS
         * @param ms
         * @returns {string}
         */
        static formatDuration(ms){
            let total = Math.max(0, Math.floor(ms / 1000));
            let h = Math.floor(total / 3600);
            let m = Math.floor((total % 3600) / 60);
            let s = total % 60;
            return [h, m, s].map(n => String(n).padStart(2, '0')).join(':');
        }

        /**
         * elapsed time of a timer in ms
         * @param timer
         * @returns {number}
         */
        static elapsed(timer){
            return timer.acc + (timer.startedAt ? Date.now() - timer.startedAt : 0);
        }

        render(mapId, systemData){
            this._systemData = systemData;

            let bodyEl = Object.assign(document.createElement('div'), {
                className: this._config.bodyClassName
            });

            this._listEl = Object.assign(document.createElement('div'), {
                className: this._config.listClassName
            });

            // "add timer" row
            let addEl = document.createElement('div');
            addEl.style.cssText = 'display:flex;gap:6px;margin-top:8px;';
            this._inputEl = Object.assign(document.createElement('input'), {
                type: 'text',
                className: 'form-control',
                placeholder: 'New timer (e.g. Mining)',
                maxLength: 30
            });
            this._inputEl.onkeydown = e => {
                if(e.key === 'Enter'){
                    this.addTimer(this._inputEl.value);
                }
            };
            let addBtnEl = Object.assign(document.createElement('button'), {
                type: 'button',
                className: 'btn btn-default',
                title: 'add timer'
            });
            addBtnEl.append(this.newIconElement(['fa-plus', 'fa-fw']));
            addBtnEl.onclick = () => this.addTimer(this._inputEl.value);
            addEl.append(this._inputEl, addBtnEl);

            bodyEl.append(this._listEl, addEl);
            this.moduleElement.append(bodyEl);
            return this.moduleElement;
        }

        init(){
            super.init();
            this.getLocalStore().getItem('timers').then(timers => {
                this._timers = Array.isArray(timers) ? timers : this._config.defaultTimers.map(label => this.newTimer(label));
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

        newTimer(label){
            return {id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, label, acc: 0, startedAt: null};
        }

        save(){
            return this.getLocalStore().setItem('timers', this._timers);
        }

        addTimer(label){
            label = (label || '').trim();
            if(!label){
                return;
            }
            this._timers.push(this.newTimer(label));
            this._inputEl.value = '';
            this.save();
            this.renderTimers();
        }

        toggleTimer(id){
            let timer = this._timers.find(t => t.id === id);
            if(!timer){
                return;
            }
            if(timer.startedAt){
                timer.acc = UtilsModule.elapsed(timer);
                timer.startedAt = null;
            }else{
                timer.startedAt = Date.now();
            }
            this.save();
            this.renderTimers();
        }

        resetTimer(id){
            let timer = this._timers.find(t => t.id === id);
            if(timer){
                timer.acc = 0;
                timer.startedAt = timer.startedAt ? Date.now() : null;
                this.save();
                this.renderTimers();
            }
        }

        removeTimer(id){
            this._timers = this._timers.filter(t => t.id !== id);
            this.save();
            this.renderTimers();
        }

        /**
         * (re)build the timer rows
         */
        renderTimers(){
            if(!this._listEl){
                return;
            }
            let rows = this._timers.map(timer => {
                let rowEl = document.createElement('div');
                rowEl.dataset.id = timer.id;
                rowEl.style.cssText = 'display:flex;align-items:center;gap:8px;padding:4px 0;';

                let labelEl = Object.assign(document.createElement('span'), {textContent: timer.label});
                labelEl.style.cssText = 'flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';

                let timeEl = Object.assign(document.createElement('span'), {
                    className: this._config.timeClassName,
                    textContent: UtilsModule.formatDuration(UtilsModule.elapsed(timer))
                });
                timeEl.style.cssText = 'font-family:monospace;font-size:16px;min-width:70px;text-align:right;';

                let btn = (icon, title, cls, fn) => {
                    let el = Object.assign(document.createElement('button'), {
                        type: 'button',
                        className: `btn btn-xs ${cls}`,
                        title: title
                    });
                    el.append(this.newIconElement([icon, 'fa-fw']));
                    el.onclick = fn;
                    return el;
                };

                rowEl.append(
                    labelEl,
                    timeEl,
                    timer.startedAt ?
                        btn('fa-pause', 'pause', 'btn-warning', () => this.toggleTimer(timer.id)) :
                        btn('fa-play', 'start', 'btn-success', () => this.toggleTimer(timer.id)),
                    btn('fa-undo', 'reset', 'btn-default', () => this.resetTimer(timer.id)),
                    btn('fa-trash', 'remove', 'btn-danger', () => this.removeTimer(timer.id))
                );
                return rowEl;
            });
            this._listEl.replaceChildren(...rows);
        }

        /**
         * update only the displayed times (no DOM rebuild)
         */
        tick(){
            for(let timer of this._timers){
                let timeEl = this._listEl && this._listEl.querySelector(`[data-id="${timer.id}"] .${this._config.timeClassName}`);
                if(timeEl){
                    timeEl.textContent = UtilsModule.formatDuration(UtilsModule.elapsed(timer));
                }
            }
        }

        startTicking(){
            this.stopTicking();
            this._tickInterval = setInterval(() => this.tick(), 1000);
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

        listClassName: 'pf-utils-timer-list',
        timeClassName: 'pf-utils-timer-time',
        defaultTimers: ['Mining', 'Exploration']
    };

    return UtilsModule;
});
