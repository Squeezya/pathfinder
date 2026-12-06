/**
 *  wormhole watch dialog: rules that notify a Discord webhook when a matching wormhole signature shows up
 */

define([
    'jquery',
    'app/init',
    'app/util',
    'bootbox'
], ($, Init, Util, bootbox) => {
    'use strict';

    let config = {
        dialogId: 'pf-watch-dialog',
        classes: ['C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'H', 'L', '0.0', 'C12', 'C13', 'C14', 'C15', 'C16', 'C17', 'C18'],
        classLabels: {H: 'HS', L: 'LS', '0.0': 'NS', C12: 'Thera', C13: 'C13 (shattered)', C14: 'Sentinel', C15: 'Barbican', C16: 'Vidette', C17: 'Conflux', C18: 'Redoubt'},
        effects: ['Magnetar', 'Red Giant', 'Pulsar', 'Wolf-Rayet', 'Cataclysmic Variable', 'Black Hole'],
        masses: {'': 'any', s: 'small', m: 'medium', l: 'large', xl: 'extra large'}
    };

    let apiUrl = () => Init.path.api + '/Watch';

    let request = (type, id, data) => $.ajax({
        type: type,
        url: apiUrl() + (id ? '/' + id : ''),
        data: data ? JSON.stringify(data) : undefined,
        contentType: 'application/json',
        dataType: 'json'
    });

    let splitList = text => String(text || '').split(',').map(v => v.trim()).filter(v => v !== '');

    let checkboxes = (name, values, labels, checked) => {
        let wrap = $('<div>');
        values.forEach(value => {
            let label = $('<label class="checkbox-inline">');
            let input = $('<input type="checkbox">').attr('name', name).val(value);
            input.prop('checked', checked.indexOf(value) !== -1);
            label.append(input).append(document.createTextNode(' ' + ((labels && labels[value]) || value)));
            wrap.append(label);
        });
        return wrap;
    };

    let massSelect = (name, value) => {
        let select = $('<select class="form-control">').attr('name', name);
        Object.keys(config.masses).forEach(key => {
            select.append($('<option>').val(key).text(config.masses[key]));
        });
        return select.val(value || '');
    };

    let group = (label, content, help) => {
        let el = $('<div class="form-group">').append($('<label>').text(label)).append(content);
        if(help){
            el.append($('<p class="help-block">').text(help));
        }
        return el;
    };

    let summary = criteria => {
        let parts = [];
        [['classes', 'leads to'], ['types', 'type'], ['names', 'system'], ['statics', 'static'], ['effects', 'effect']].forEach(pair => {
            if(criteria[pair[0]] && criteria[pair[0]].length){
                parts.push(pair[1] + ': ' + criteria[pair[0]].join(' / '));
            }
        });
        if(criteria.massMin){
            parts.push('at least ' + config.masses[criteria.massMin]);
        }
        if(criteria.massMax){
            parts.push('at most ' + config.masses[criteria.massMax]);
        }
        return parts.join('; ');
    };

    let buildForm = (rule, dmEnabled) => {
        let criteria = rule ? rule.criteria : {};
        let form = $('<form>');
        form.append(group('Name', $('<input type="text" class="form-control" name="name" maxlength="100">').val(rule ? rule.name : '')));
        form.append(group('Discord webhook URL' + (dmEnabled ? ' (optional)' : ''),
            $('<input type="text" class="form-control" name="webhook" autocomplete="off">')
                .attr('placeholder', rule && rule.webhook ? 'unchanged (' + rule.webhook + ')' : 'https://discord.com/api/webhooks/...'),
            'Posts into a channel. Channel settings > Integrations > Webhooks. Stored encrypted.'));
        if(dmEnabled){
            form.append(group('Discord user ID (optional)',
                $('<input type="text" class="form-control" name="discordUserId" autocomplete="off" inputmode="numeric">')
                    .val(rule ? rule.discordUserId : ''),
                'Sends a direct message instead of posting in a channel. You must share a Discord server with the bot and allow direct ' +
                'messages from server members. Enable Developer Mode (Discord settings > Advanced), then right-click your name > Copy User ID.'));
        }
        form.append($('<p class="help-block">').text('A wormhole matches when all filled-in filters match. Empty filters are ignored. ' +
            'A wormhole whose type is known but not its other side (e.g. K162) only matches filters it can answer.'));
        form.append(group('Leads to class', checkboxes('classes', config.classes, config.classLabels, criteria.classes || [])));
        form.append(group('Wormhole types', $('<input type="text" class="form-control" name="types">').val((criteria.types || []).join(', ')), 'Comma separated, e.g. K162, H296'));
        form.append(group('Jump mass', $('<div class="form-inline">')
            .append('at least ').append(massSelect('massMin', criteria.massMin))
            .append(' at most ').append(massSelect('massMax', criteria.massMax))));
        form.append(group('System name (once connected)', $('<input type="text" class="form-control" name="names">').val((criteria.names || []).join(', ')), 'Comma separated, * is a wildcard, e.g. Sentinel*, J1226*'));
        form.append(group('Has static (once connected)', $('<input type="text" class="form-control" name="statics">').val((criteria.statics || []).join(', ')), 'Wormhole types, e.g. N110, K346'));
        form.append(group('System effect (once connected)', checkboxes('effects', config.effects, null, criteria.effects || [])));
        return form;
    };

    let readForm = form => {
        let values = name => form.find('input[name="' + name + '"]:checked').map((i, el) => el.value).get();
        return {
            name: form.find('[name="name"]').val(),
            webhook: form.find('[name="webhook"]').val(),
            discordUserId: form.find('[name="discordUserId"]').val(),
            criteria: {
                classes: values('classes'),
                types: splitList(form.find('[name="types"]').val()),
                names: splitList(form.find('[name="names"]').val()),
                statics: splitList(form.find('[name="statics"]').val()),
                effects: values('effects'),
                massMin: form.find('[name="massMin"]').val(),
                massMax: form.find('[name="massMax"]').val()
            }
        };
    };

    let errorText = jqXHR => {
        let response = jqXHR.responseJSON;
        return (response && response.error) || (jqXHR.status + ' ' + jqXHR.statusText);
    };

    let showTestResults = results => {
        let labels = {webhook: 'Webhook', dm: 'Direct message'};
        let keys = Object.keys(results);
        if(!keys.length){
            Util.showNotify({title: 'Nothing to test', text: 'This rule has no Discord target.', type: 'error'});
        }
        keys.forEach(key => {
            let result = results[key];
            Util.showNotify(result === true ?
                {title: labels[key] + ': test message sent', type: 'success'} :
                {title: labels[key] + ' failed', text: result, type: 'error'});
        });
    };

    $.fn.showWatchDialog = function(){
        if(Util.getOpenDialogs().length > 0){
            return false;
        }

        let body = $('<div>').attr('id', config.dialogId);
        let dialog = bootbox.dialog({
            title: 'Wormhole watch',
            message: body,
            show: false,
            buttons: {close: {label: 'close', className: 'btn-default'}}
        });

        let renderList = () => {
            body.empty().append($('<p class="text-muted">').text('Get a Discord message when a wormhole signature on a map you can access matches a rule. ' +
                'Each wormhole notifies once per rule.'));
            request('GET').done(response => {
                let rules = response.rules;
                let list = $('<div>');
                if(!rules.length){
                    list.append($('<p>').text('No rules yet.'));
                }
                rules.forEach(rule => {
                    let row = $('<div class="well well-sm">');
                    row.append($('<strong>').text(rule.name + (rule.active ? '' : ' (paused)')));
                    row.append($('<div class="text-muted">').text(summary(rule.criteria)));
                    row.append($('<div class="text-muted">').text('Sends to: ' + [rule.webhook ? 'webhook' : '',
                        rule.discordUserId ? 'direct message' + (rule.dmVerified ? '' : ' (not verified yet)') : ''].filter(v => v).join(' + ')));
                    let buttons = $('<div class="btn-group btn-group-xs" style="margin-top:5px">');
                    let button = (label, onClick) => $('<button type="button" class="btn btn-default">').text(label).on('click', onClick);
                    buttons.append(
                        button('Edit', () => renderForm(rule, response.dmEnabled)),
                        rule.discordUserId && !rule.dmVerified ? button('Verify DM', () => renderVerify(rule, null)) : '',
                        button(rule.active ? 'Pause' : 'Resume', () => request('PATCH', rule.id, {active: !rule.active}).done(renderList)),
                        button('Test', e => {
                            let btn = $(e.target).prop('disabled', true);
                            request('POST', rule.id).done(r => showTestResults(r.results)).always(() => btn.prop('disabled', false));
                        }),
                        button('Delete', () => request('DELETE', rule.id).done(renderList))
                    );
                    row.append(buttons);
                    list.append(row);
                });
                list.append($('<button type="button" class="btn btn-success">').text('New rule').on('click', () => renderForm(null, response.dmEnabled)));
                body.append(list);
            }).fail(jqXHR => body.append($('<p class="text-danger">').text(errorText(jqXHR))));
        };

        let renderForm = (rule, dmEnabled) => {
            body.empty();
            let form = buildForm(rule, dmEnabled);
            let error = $('<p class="text-danger">');
            let save = $('<button type="button" class="btn btn-success">').text('Save').on('click', () => {
                let data = readForm(form);
                let call = rule ? request('PATCH', rule.id, data) : request('PUT', null, data);
                call.done(saved => {
                    if(saved.discordUserId && !saved.dmVerified){
                        renderVerify(saved, saved.verifyError);
                    }else{
                        renderList();
                    }
                }).fail(jqXHR => error.text(errorText(jqXHR)));
            });
            let cancel = $('<button type="button" class="btn btn-default">').text('Cancel').on('click', renderList);
            body.append(form, error, save, ' ', cancel);
        };

        // the bot sent a code to the Discord user id: the owner types it back to prove the id is theirs
        let renderVerify = (rule, sendError) => {
            body.empty();
            body.append($('<p>').text(sendError ?
                'The code could not be sent: ' + sendError :
                'Enter the 6 digit code the bot sent you as a Discord direct message. It is valid for 10 minutes.'));
            let input = $('<input type="text" class="form-control" maxlength="6" inputmode="numeric" autocomplete="off">');
            let message = $('<p class="text-danger">');
            let button = (label, className, onClick) => $('<button type="button" class="btn">').addClass(className).text(label).on('click', onClick);
            body.append(input, message,
                button('Verify', 'btn-success', () => request('PATCH', rule.id, {verifyCode: input.val()}).done(renderList).fail(jqXHR => message.text(errorText(jqXHR)))),
                ' ',
                button('Send a new code', 'btn-default', () => request('PATCH', rule.id, {sendCode: true})
                    .done(r => message.text(r.verifyError || 'A new code was sent.')).fail(jqXHR => message.text(errorText(jqXHR)))),
                ' ',
                button('Later', 'btn-default', renderList));
        };

        dialog.on('shown.bs.modal', renderList);
        dialog.modal('show');
    };
});
