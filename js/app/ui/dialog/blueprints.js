/**
 *  blueprint copy prices dialog
 */

define([
    'jquery',
    'app/init',
    'app/util',
    'bootbox'
], ($, Init, Util, bootbox) => {
    'use strict';

    let config = {
        dialogClass: 'pf-blueprints-dialog'
    };

    let formatIsk = value => {
        let digits = {maximumFractionDigits: 1};
        return value >= 1e9 ?
            (value / 1e9).toLocaleString('en-US', digits) + 'B' :
            (value / 1e6).toLocaleString('en-US', digits) + 'M';
    };

    /**
     * format the server response for the template
     * -> a copy with unknown runs shows its price per run but is not part of the totals
     * @param {Object} response
     * @returns {Object}
     */
    let getTemplateData = response => {
        let totalMin = 0;
        let totalMedian = 0;
        let unknownRuns = false;

        let locations = (response.locations || []).map(location => {
            let rows = location.blueprints.map(blueprint => {
                let price = blueprint.price;
                let runs = blueprint.runs;
                let value = price && runs ? price.median * runs * blueprint.qty : 0;
                if(price && runs){
                    totalMin += price.min * runs * blueprint.qty;
                    totalMedian += value;
                }
                unknownRuns = unknownRuns || !runs;

                return {
                    qty: blueprint.qty,
                    typeId: blueprint.typeId,
                    name: blueprint.name,
                    runs: runs || '?',
                    efficiency: runs ? blueprint.me + '/' + blueprint.te : '?',
                    perRun: price ? formatIsk(price.min) + ' / ' + formatIsk(price.median) : '-',
                    value: value ? formatIsk(value) : '-',
                    sortValue: value,
                    listings: price ? price.count : 0,
                    fewListings: !price || price.count <= 2
                };
            });
            rows.sort((a, b) => b.sortValue - a.sortValue || a.name.localeCompare(b.name));

            return {
                name: location.name,
                rows: rows,
                hasRows: rows.length > 0
            };
        });

        return {
            error: response.error,
            locations: locations,
            inSpace: response.docked === false,
            totalMin: formatIsk(totalMin),
            totalMedian: formatIsk(totalMedian),
            unknownRuns: unknownRuns,
            noPrices: !response.pricesUpdated,
            pricesUpdated: response.pricesUpdated
        };
    };

    /**
     * show blueprint copy prices dialog
     */
    $.fn.showBlueprintsDialog = function(){
        requirejs(['text!templates/dialog/blueprints.html', 'mustache'], (template, Mustache) => {
            let dialog = bootbox.dialog({
                className: config.dialogClass,
                title: 'Blueprint copy prices',
                size: 'large',
                message: '<p class="text-center"><i class="fas fa-sync fa-spin"></i>&nbsp;&nbsp;Reading your blueprints…</p>'
            });

            let render = response => {
                dialog.find('.bootbox-body').html(Mustache.render(template, getTemplateData(response)));
            };

            Util.request('GET', 'Blueprint').then(
                payload => render(payload.data),
                () => render({error: 'Could not load your blueprints.'})
            );
        });
    };
});
