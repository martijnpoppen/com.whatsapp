import Homey from 'homey';
import { GetGUID, sleep, clientTag } from '../../lib/helpers/index.mjs';
import whatsappClient from '../../lib/com.whatsapp.api/index.mjs';
import { parsePhoneNumberWithError } from 'libphonenumber-js';

// How long to wait after a pair session closes before deciding its client is
// an orphan. On a successful pair the device is created as the session ends,
// and it has to be registered before we can tell "abandoned" from "just paired".
const ORPHAN_SWEEP_DELAY_MS = 15000;

// How long a pairing attempt outlives its pair dialog. On a phone the user has
// to leave the Homey app to type the code into WhatsApp, and Homey closes the
// pair session while the app is in the background (reports f022b4ef, 82fffc9e:
// linked, then "pair session disconnected" ~30s in). The WhatsApp side is fine,
// so keep it: the next "Add device" picks it up instead of starting over.
const DETACHED_TTL_MS = 30 * 60 * 1000;
// Nobody is waiting on screen, so no need for the 4s pace of the pair dialog.
// Every check logs a "Client exists" line, which flooded diagnostic reports
// (8f7aa035, e2ff6e69) while a closed dialog's code was still pending.
const DETACHED_POLL_MS = 15000;

// How long the device list waits for WhatsApp to confirm the link. The unregistered socket gives up on its own after ~3 min
// (QR refs exhausted -> auth_failure), which ends the wait earlier with the
// reason.
const LINK_WAIT_MS = 120000;

export default class mainDriver extends Homey.Driver {
    async onInit() {
        this.homey.app.log('[Driver] - init', this.id);
        this.homey.app.log(`[Driver] - version`, Homey.manifest.version);
        this.WhatsappClients = [];
        this.detached = null;
        this.homeyCloudId = await this.homey.cloud.getHomeyId();

        const devices = this.getDevices();

        devices.forEach(async (device) => {
            const deviceObject = device.getData();
            await this.setWhatsappClient(deviceObject.id, device);
        });
    }

    async setWhatsappClient(deviceId, device = null) {
        if (this.WhatsappClients[deviceId]) {
            delete this.WhatsappClients[deviceId];
        }

        this.WhatsappClients[deviceId] = new whatsappClient({
            deviceId,
            homeyData: {
                driver: this,
                device,
                app: this.homey.app
            }
        });
    }

    // Every *pair* attempt mints a fresh guid, so abandoning the dialog used to
    // leave its client behind for the lifetime of the app: a live socket,
    // reconnect timers and event listeners under a guid that will never become
    // a device. Repeat attempts for one number stacked up several of them, each
    // still asking WhatsApp for pairing codes for that number.
    async destroyOrphanedClient(guid) {
        if (!guid) return;

        // A guid that became a real device is not an orphan. Repair also reuses
        // the device's own id, so this covers repair sessions too.
        const isDevice = this.getDevices().some((device) => device.getData().id === guid);
        if (isDevice) return;

        const client = this.WhatsappClients[guid];
        if (!client) return;

        this.homey.app.log(`[Driver] ${this.id} - destroying orphaned pairing client`, { client: clientTag(guid) });

        try {
            await client.deleteDevice();
        } catch (error) {
            this.homey.app.error(`[Driver] ${this.id} - orphaned client teardown error`, error);
        }

        delete this.WhatsappClients[guid];
    }

    isDeviceGuid(guid) {
        return this.getDevices().some((device) => device.getData().id === guid);
    }

    // The pair dialog closed while its attempt was still alive. Keep the
    // WhatsApp client running and watch it without a session: a code typed in
    // after the dialog closed still links, and the next pair session resumes it.
    detachPairing() {
        const guid = this.guid;
        if (!guid || !this.WhatsappClients[guid]) return;

        // Already done: a repair that finished in its dialog, or a pair whose
        // device was just created.
        if (this.type === 'repair' && this.pairFinished) return;
        if (this.type === 'pair' && this.isDeviceGuid(guid)) return;

        // A failed attempt has nothing worth keeping.
        if (this.pairFailed) {
            this.homey.setTimeout(() => {
                this.destroyOrphanedClient(guid).catch((error) =>
                    this.homey.app.error(`[Driver] ${this.id} - destroyOrphanedClient failed`, error)
                );
            }, ORPHAN_SWEEP_DELAY_MS);
            return;
        }

        // Only one attempt is kept. An older one was abandoned for this one.
        if (this.detached && this.detached.guid !== guid) this.dropDetached(this.detached, true);
        else if (this.detached) this.dropDetached(this.detached, false);

        const detached = {
            guid,
            type: this.type,
            device: this.device,
            phonenumber: this.phonenumber,
            linked: !!this.pairFinished
        };
        this.detached = detached;

        this.homey.app.log(`[Driver] ${this.id} - pair dialog closed, keeping WhatsApp session`, {
            client: clientTag(guid),
            type: detached.type,
            linked: detached.linked
        });

        detached.interval = this.homey.setInterval(() => {
            this.checkDetached(detached).catch((error) => this.homey.app.error(`[Driver] ${this.id} - checkDetached failed`, error));
        }, DETACHED_POLL_MS);

        detached.expiry = this.homey.setTimeout(() => {
            if (this.detached !== detached) return;
            this.homey.app.log(`[Driver] ${this.id} - detached pairing expired`, { client: clientTag(guid) });
            this.dropDetached(detached, true);
        }, DETACHED_TTL_MS);
    }

    stopDetachedPolling(detached) {
        if (detached.interval) {
            this.homey.clearInterval(detached.interval);
            detached.interval = null;
        }
    }

    // Forget a kept attempt. `destroy` also tears its client down, unless it
    // became a device in the meantime (destroyOrphanedClient checks that).
    dropDetached(detached, destroy) {
        this.stopDetachedPolling(detached);
        if (detached.expiry) {
            this.homey.clearTimeout(detached.expiry);
            detached.expiry = null;
        }
        if (this.detached === detached) this.detached = null;

        if (destroy && detached.type === 'pair') {
            this.destroyOrphanedClient(detached.guid).catch((error) =>
                this.homey.app.error(`[Driver] ${this.id} - destroyOrphanedClient failed`, error)
            );
        }
    }

    async checkDetached(detached) {
        if (this.detached !== detached) return this.stopDetachedPolling(detached);

        // The normal end of a successful pair: the dialog closes as the device
        // is created. Nothing to keep then.
        if (detached.type === 'pair' && this.isDeviceGuid(detached.guid)) return this.dropDetached(detached, false);

        const client = this.WhatsappClients[detached.guid];
        if (!client) return this.dropDetached(detached, false);

        const data = await client.getData().catch(() => null);
        if (!data || data.clientID !== detached.guid) return;

        if (data.type === 'READY') {
            detached.linked = true;
            // Nothing left to watch; this also keeps the log from filling up.
            this.stopDetachedPolling(detached);

            if (detached.type === 'repair' && detached.device) {
                // A repaired device needs no new dialog: finish it here.
                this.homey.app.log(`[Driver] ${this.id} - repair linked after its dialog closed, finishing`, {
                    client: clientTag(detached.guid)
                });
                await this.completeRepair(detached.device, detached.phonenumber);
                this.dropDetached(detached, false);
                return;
            }

            this.homey.app.log(`[Driver] ${this.id} - linked after the pair dialog closed, waiting for "Add device"`, {
                client: clientTag(detached.guid)
            });
            return;
        }

        if (data.type === 'ERROR') {
            this.homey.app.log(`[Driver] ${this.id} - detached pairing failed`, { client: clientTag(detached.guid), reason: data.msg });
            this.dropDetached(detached, true);
        }
    }

    // A kept pair attempt that a new pair session can take over, with its
    // current state (CODE or READY), or null.
    async resumableDetached() {
        const detached = this.detached;
        if (!detached || detached.type !== 'pair') return null;
        if (this.isDeviceGuid(detached.guid)) {
            this.dropDetached(detached, false);
            return null;
        }

        const client = this.WhatsappClients[detached.guid];
        const data = client ? await client.getData().catch(() => null) : null;
        if (!data || data.clientID !== detached.guid) return null;
        if (data.type !== 'READY' && data.type !== 'CODE') return null;

        return { detached, state: data.type };
    }

    // Make this pair session continue the kept attempt.
    adoptDetached(detached) {
        this.dropDetached(detached, false);
        this.guid = detached.guid;
        this.phonenumber = detached.phonenumber;
        this.homey.app.log(`[Driver] ${this.id} - resuming pairing`, { client: clientTag(detached.guid), linked: detached.linked });
    }

    async completeRepair(device, phonenumber) {
        await device.setSettings({ phonenumber }).catch((error) => this.homey.app.error(`[Driver] ${this.id} - repair setSettings`, error));
        device.attachWhatsappClient();
        await device.setWhatsappClient();
    }

    stopCheckInterval(ctx) {
        if (ctx._checkInterval) {
            ctx.homey.clearInterval(ctx._checkInterval);
            ctx._checkInterval = null;
        }
    }

    async setCheckInterval(ctx, session, guid) {
        // Idempotent: the pairing-code view triggers a showView on the driver
        // as well as being reached from the poll below, and restarting the
        // interval there used to reset the poll on every re-render.
        if (ctx._checkInterval) return;

        // A failed attempt is final for this pair session. Without this the
        // pairing-code view, re-shown below to report the failure, would start
        // the poll again, see ERROR again and re-show itself every 4s.
        if (ctx.pairFailed) return;

        ctx._checkInterval = ctx.homey.setInterval(async () => {
            try {
                if (!ctx.WhatsappClients[guid]) {
                    ctx.homey.app.log(`[Driver] ${ctx.id} - setCheckInterval - client gone, stopping`);
                    ctx.stopCheckInterval(ctx);
                    return;
                }

                const data = await ctx.WhatsappClients[guid].getData();

                // getData() returns false while the client is still starting up.
                if (!data || data.clientID !== guid) return;

                // Only when something changed: logging every 4s poll pushed
                // the start of the pairing out of the diagnostic report
                // (ad3514c8) — Homey keeps only the end of the log.
                const logKey = `${data.type}:${data.msg}`;
                if (ctx._lastPollLog !== logKey) {
                    ctx._lastPollLog = logKey;
                    // data carries the real clientID — the /userdata/auth directory name. Tag it.
                    ctx.homey.app.log(`[Driver] ${ctx.id} - setCheckInterval - ${data.type}`, {
                        ...data,
                        clientID: clientTag(data.clientID),
                        // The phone number rides along in data; diagnostics reports
                        // are not the place for it.
                        usePairingCode: !!data.usePairingCode
                    });
                }

                if (data.type === 'READY') {
                    ctx.stopCheckInterval(ctx);

                    // Hand the device its client back here: the user's phone
                    // reports the link a moment before this dialog advances, and
                    // closing the dialog then left the device with a null client
                    // and every flow card throwing. This runs whether or not the
                    // dialog is still open.
                    if (ctx.device) ctx.device.attachWhatsappClient();

                    // Nothing to navigate from here: a driver-side showView is
                    // ignored while the pairing-code view is open (reports
                    // cdf9bd81, c4ef28a8). The view sees `linked` on its next
                    // poll and moves on itself.
                    await ctx.finishPairing(ctx);
                    return;
                }

                if (data.type === 'CODE') {
                    const isNewCode = ctx.code !== data.msg;
                    ctx.code = data.msg;
                    ctx.pairError = null;

                    if (!session) return;

                    // Push it, but the view also pulls it via `get_pairing_code`
                    // once its listener is actually attached — session.emit() is
                    // fire-and-forget and is dropped when the target view has not
                    // finished loading, which is why the code never showed up.
                    if (isNewCode) session.emit('code', data.msg);

                    if (!ctx.codeShown) {
                        ctx.codeShown = true;
                        // Show the view once. It used to be re-shown on every
                        // poll (clientInfo stays CODE until the user pairs),
                        // which reloaded the page every 4s and wiped whatever
                        // had just been rendered into it.
                        await session.showView('whatsapp_pairing_code');
                    }

                    // Deliberately keep polling: after the user types the code
                    // into WhatsApp we still need READY (or ERROR) to move on.
                    return;
                }

                if (data.type === 'ERROR') {
                    ctx.stopCheckInterval(ctx);
                    ctx.failPairing(ctx, session, data.msg);
                    return;
                }

                if (data.type === 'CLOSED') {
                    ctx.stopCheckInterval(ctx);
                    if (session) return session.showView('done');
                }
            } catch (error) {
                ctx.homey.app.error(`[Driver] ${ctx.id} setCheckInterval error`, error);
                ctx.stopCheckInterval(ctx);
            }
        }, 4000);
    }

    // The pairing attempt is dead: the code expired, WhatsApp closed the
    // socket, or the reconnect after linking gave up. Only the pairing-code view
    // can show that — the `loading` view is Homey's own spinner template and
    // ignores `pair_error`, so a failure that landed while it was up left the
    // user watching a spinner that never stops. Always
    // move to the pairing-code view and let it show the reason.
    failPairing(ctx, session, reason) {
        ctx.homey.app.log(`[Driver] ${ctx.id} - pairing failed`, { reason });

        ctx.pairFailed = true;
        ctx.pairError = `${ctx.homey.__('pair.failed')} (${reason || 'unknown error'})`;
        // The old code is useless now; the view must not show it over the error.
        ctx.code = null;
        ctx.codeShown = true;

        if (!session) return;

        // Push for a pairing-code view that is already mounted, then show the
        // view for every other case. A (re)loaded view pulls the error itself.
        session.emit('pair_failed', ctx.pairError);
        session.showView('whatsapp_pairing_code').catch((error) =>
            ctx.homey.app.error(`[Driver] ${ctx.id} - showView after pairing failure`, error)
        );
    }

    resetPairState() {
        this.code = null;
        this.codeShown = false;
        this.pairError = null;
        this.pairFailed = false;
        this.pairFinished = false;
        this.resumed = false;
        this._lastPollLog = null;
        this._finishing = null;
        this.results = [];
    }

    // Never call session.showView() from inside the showView handler and wait
    // on it: Homey can drop a navigation issued while it is still switching to
    // the view whose handler is running. Run it after the handler returned.
    navigate(session, view, delay = 500) {
        if (!session) return;

        this.homey.setTimeout(() => {
            session.showView(view).catch((error) => this.homey.app.error(`[Driver] ${this.id} - showView ${view} failed`, error));
        }, delay);
    }

    // WhatsApp confirmed the link (READY). Build the result once, whichever of
    // the poll or the device list gets here first. No
    // navigation here: a session.showView() from the driver is silently ignored
    // while the user is on the custom pairing-code view (report c4ef28a8: four
    // showView('list_devices') calls, no error, the list never opened). The
    // views move on themselves — see nextView() and the pairing-code view.
    async finishPairing(ctx) {
        if (ctx.pairFinished) return;
        if (ctx._finishing) return ctx._finishing;

        ctx._finishing = (async () => {
            ctx.stopCheckInterval(ctx);

            ctx.results = [
                {
                    name: `Whatsapp`,
                    data: {
                        id: ctx.guid
                    },
                    settings: {
                        phonenumber: ctx.phonenumber
                    }
                }
            ];

            ctx.homey.app.log(
                `[Driver] ${ctx.id} - Found devices - `,
                ctx.results.map((result) => ({ name: result.name, client: clientTag(result.data.id) }))
            );

            if (ctx.type === 'repair' && ctx.device) {
                await ctx.completeRepair(ctx.device, ctx.phonenumber);
            }

            ctx.pairFinished = true;
        })();

        try {
            await ctx._finishing;
        } finally {
            ctx._finishing = null;
        }
    }

    nextView() {
        return this.type === 'repair' ? 'done' : 'list_devices';
    }

    // Wait until WhatsApp confirmed the link (true), the attempt failed
    // (throws with the reason) or the timeout passed (false). Used by the
    // device list, should it ever open before the link is done. Checks the client itself, so it works even when the poll
    // interval has stopped.
    async waitForLink(session, timeoutMs = LINK_WAIT_MS) {
        const deadline = Date.now() + timeoutMs;

        while (Date.now() < deadline) {
            if (this.pairFinished) return true;
            if (this.pairFailed) throw new Error(this.pairError || 'Pairing failed');

            const client = this.WhatsappClients[this.guid];
            const current = client ? await client.getData().catch(() => null) : null;

            if (current && current.type === 'READY') {
                await this.finishPairing(this);
                return true;
            }

            if (current && current.type === 'ERROR') {
                this.stopCheckInterval(this);
                this.failPairing(this, session, current.msg);
                throw new Error(this.pairError);
            }

            await sleep(1000);
        }

        return false;
    }

    async onPair(session) {
        this.type = 'pair';
        this.device = null;
        this.resetPairState();

        this.stopCheckInterval(this);

        this.setPairingSession(session);
    }

    async onRepair(session, device) {
        const settings = device.getSettings();
        this.type = 'repair';
        this.device = device;
        this.phonenumber = settings.phonenumber;
        this.resetPairState();

        // Clear any running check interval from a previous pairing/repair
        this.stopCheckInterval(this);

        // A repair of this device that is still being watched after its
        // dialog closed is replaced by this one.
        if (this.detached && this.detached.guid === device.getData().id) this.dropDetached(this.detached, false);

        await device.removeWhatsappClient();

        this.setPairingSession(session);
    }

    async setPairingSession(session) {
        const deviceObject = this.device && this.device.getData();

        this.guid = deviceObject ? deviceObject.id : `${this.homeyCloudId}_${GetGUID()}`;

        session.setHandler('showView', async (view) => {
            this.homey.app.log(`[Driver] ${this.id} - currentView:`, { view, type: this.type });

            if (view === 'whatsapp_consent') {
                const devices = this.getDevices();
                if (devices.length >= 2 && this.type === 'pair') {
                    session.showView('whatsapp_max');

                    return false;
                }
            }

            if (view === 'whatsapp_pairing_code') {
                this.homey.app.log(`[Driver] ${this.id} - pairing code view`, { client: clientTag(this.guid), hasCode: !!this.code });

                // Best-effort push. The view pulls via `get_pairing_code` as
                // soon as its script runs, which is the path we actually rely
                // on — this handler fires while the view is still loading, so
                // an emit here has nothing listening on the other end yet.
                if (this.code) session.emit('code', this.code);

                await this.setCheckInterval(this, session, this.guid);
            }

            if (view === 'loading') {
                // set_phone adopted a kept attempt for this number: its client
                // is still waiting with a valid code. Show that code again
                // instead of asking WhatsApp for a new one.
                if (this.resumed) {
                    this.resumed = false;
                    this.codeShown = false;
                    await this.setCheckInterval(this, session, this.guid);
                    return;
                }

                this.resetPairState();

                await this.setWhatsappClient(this.guid, this.device); // don't send device during repair. we need a fresh client

                // forceNewSession: wipe /userdata/auth/<guid> before connecting.
                // Without it Baileys loads the existing creds.json, sees
                // `registered === true` and never calls requestPairingCode.
                await this.WhatsappClients[this.guid].addDevice(this.phonenumber, true);
                await this.setCheckInterval(this, session, this.guid);
            }
        });

        // The pairing-code view asks for the code itself once it is mounted.
        // session.emit() is fire-and-forget with no buffering, so any push that
        // happens before the view finished loading is silently lost; pulling
        // removes that race entirely.
        session.setHandler('get_pairing_code', async () => {
            return {
                code: this.code || null,
                error: this.pairError || null,
                failed: !!this.pairFailed,
                // The view navigates itself once this is true.
                linked: !!this.pairFinished,
                next: this.nextView()
            };
        });

        session.setHandler('disconnect', async () => {
            this.homey.app.log(`[Driver] ${this.id} - pair session disconnected`);
            this.stopCheckInterval(this);

            // Leaving the dialog (on a phone: switching to WhatsApp to type the
            // code) must not end the WhatsApp session.
            this.detachPairing();
        });

        // Asked by the first pair view when it loads. If an earlier dialog
        // closed after WhatsApp had linked, go straight to the device list.
        session.setHandler('resume_pairing', async () => {
            if (this.type !== 'pair') return { view: null };

            const resumable = await this.resumableDetached();
            if (!resumable || resumable.state !== 'READY') return { view: null };

            this.adoptDetached(resumable.detached);
            await this.finishPairing(this);

            return { view: 'list_devices' };
        });

        session.setHandler('list_devices', async () => {
            this.homey.app.log(`[Driver] ${this.id} - list_devices requested`, { linked: !!this.pairFinished });

            // Safety net: if the list opens before the link is confirmed, wait
            // for it here — the template shows its own spinner meanwhile.
            const linked = await this.waitForLink(session);
            if (!linked) throw new Error(this.homey.__('pair.code_not_entered'));

            return this.results;
        });

        session.setHandler('set_phone', async ({ number }) => {
            const phoneNumber = parsePhoneNumberWithError(number);
            if (!phoneNumber.isValid()) {
                return false;
            }

            this.phonenumber = phoneNumber.number.replace('+', '');
            this.phonenumber = this.phonenumber.replace(' ', '');
            this.phonenumber = this.phonenumber.replace(' ', '');
            this.phonenumber = this.phonenumber.replace(' ', '');

            // An earlier dialog closed while its code was still valid. Same
            // number: continue with that code. Otherwise it is abandoned, and
            // it must stop asking WhatsApp for codes.
            const resumable = await this.resumableDetached();
            if (resumable && resumable.state === 'CODE') {
                if (resumable.detached.phonenumber === this.phonenumber) {
                    this.adoptDetached(resumable.detached);
                    this.resumed = true;
                } else {
                    this.dropDetached(resumable.detached, true);
                }
            }

            return true;
        });
    }
}
