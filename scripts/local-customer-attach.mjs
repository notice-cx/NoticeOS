import { existsSync } from 'node:fs';
import path from 'node:path';
import { openCustomerOperating } from './local-customer-operating.mjs';
import { privateDirectory, startCustomerRuntime } from './local-customer.mjs';
import { startLocalCustomerSchedules } from './local-customer-schedules.mjs';
import { localMailbox, smtpIdentityMail } from './local-identity-mail.mjs';

/** Start the same customer app without provisioning, rotating logins or
 * changing database ownership. */
export async function startAttachedCustomer(plan, file, {
  startSchedules = startLocalCustomerSchedules, googleTransport, collectorTransport = googleTransport, calendarTransport, dataForSeoTransport, smtpLaunch, build,
} = {}) {
  const db = await openCustomerOperating(plan, file);
  return startPreparedCustomer(plan, db, { startSchedules, collectorTransport, calendarTransport, dataForSeoTransport, smtpLaunch, build });
}

export async function startPreparedCustomer(plan, db, {
  startSchedules = startLocalCustomerSchedules, googleTransport, collectorTransport = googleTransport, googleSetupTransport, calendarTransport, dataForSeoTransport, smtpLaunch, deployment, build,
} = {}) {
  const { operating, signal } = db;
  let app, closing;
  const close = () => {
    closing ??= (async () => {
      try { await app?.close(); } finally { await db.close(); }
    })();
    return closing;
  };
  try {
    const owned = dir => privateDirectory(dir, !existsSync(dir));
    const customer = owned(db.customer);
    const membershipMail = operating.mailRecipients === undefined;
    if (membershipMail && !operating.mailDelivery) throw new Error('Customer mail requires a configured relay or recipient list.');
    const outbox = operating.mailDelivery ? undefined : owned(path.join(customer, 'mail'));
    // Only the private Tower binding can submit a message. In membership mode
    // the fixed invitation and sign-in routes authorize its recipient.
    const accepts = email => membershipMail || operating.mailRecipients.includes(email.toLowerCase());
    const deliver = operating.mailDelivery ? smtpIdentityMail(operating.mailDelivery, accepts, { launch: smtpLaunch, signal })
      : localMailbox(outbox, accepts);
    app = await startCustomerRuntime(plan, { customer, outbox, workerState: deployment?.workerState ?? owned(path.join(customer, 'worker-state')),
      deliver, mailFrom: operating.mailDelivery?.from, membershipMail, installationOperators: operating.installationOperators,
      workspaces: operating.workspaces, connectionString: db.address, identityDatabase: operating.identityAddress,
      grantConnectionString: operating.grantAddress, credentialsKey: operating.credentialsKey, hostGoogleClient: operating.hostGoogleClient,
      identitySecret: operating.identitySecret, ntasksOrigin: operating.ntasksOrigin,
      startSchedules, resumeSince: db.resumeSince, backupResumeSince: db.backupResumeSince, deployment, build,
      operating: { googleDaily: operating.googleDaily, extendedArchives: operating.extendedArchives, collectorTransport, googleSetupTransport, calendarTransport,
        collectorProviders: operating.collectorProviders, sitePulls: operating.sitePulls,
        siteChecks: operating.siteChecks, calendars: operating.calendars, models: operating.models, revenueNotices: operating.revenueNotices, taskFollowups: operating.taskFollowups,
        paidDataForSeo: operating.paidDataForSeo, dataForSeoTransport,
        siteReports: operating.siteReports, demoWorkspaceId: operating.demoWorkspaceId, signal } });
    db.ready();
    return Object.freeze({ ...app, close });
  } catch (error) {
    await close();
    throw error;
  }
}
