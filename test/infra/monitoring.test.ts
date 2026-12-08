/**
 * CDK assertions for outage alerting (lib/chatbot-api/monitoring/monitoring.ts).
 *
 * Alerting has a failure mode the thing it watches does not: an alarm that
 * cannot fire is indistinguishable from a system that never breaks. Every
 * assertion here pins a property whose silent loss would leave Slack quiet
 * during an outage, which is worse than having no alarms at all because it
 * looks like coverage.
 *
 * The two that matter most:
 *
 *   - The sweep heartbeat must stay treatMissingData: BREACHING. A stopped
 *     EventBridge rule emits no datapoints, so the CloudWatch default
 *     (MISSING) renders a dead schedule as healthy. That is the exact failure
 *     the heartbeat exists to catch.
 *   - There must be NO alarm on the pipeline's ExecutionsFailed. Every Task in
 *     iep-processing.asl.json catches into RecordFailure, which now ends the
 *     execution in a Fail state, so that metric moves once per failed document.
 *     RECORD_FAILURE (DocumentFailureAlarm) already pages for exactly the same
 *     event, so a second alarm on the metric would alert twice per failure. A
 *     future change adding one should fail here.
 *
 * Synthesizes staging once, then production once, because the alarm and topic
 * names are environment-derived and prod is the one that pages a human.
 */
import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';

/** Every alarm the construct is expected to create, by name suffix. */
const EXPECTED_ALARM_SUFFIXES = [
  'a document failed to process',
  'document stuck: pipeline execution timed out',
  'pending-upload sweep has stopped running',
  'pending-upload sweep failing to invoke',
  'API returning 5xx',
  'pipeline step failing: Mistral OCR',
  'pipeline step failing: PII redaction',
  'pipeline step failing: parsing agent',
  'pipeline step failing: translation',
  'pipeline step failing: finalize results',
  'login broken: PreSignUp trigger failing',
  'login broken: DefineAuthChallenge trigger failing',
  'login broken: CreateAuthChallenge (sends the SMS code) trigger failing',
  'login broken: VerifyAuthChallenge (checks the SMS code) trigger failing',
  'DynamoDB throttling: IEP documents',
  'DynamoDB throttling: user profiles',
  'signup flood: someone is abusing the signup form',
  'signup volume far above normal, test accounts included',
  'login codes being requested for numbers we do not serve',
  'login codes are being refused: the sending limit is reached',
  'login codes are not being delivered',
  // Per environment since the classifier attributes each failure to the
  // stack that sent it; staging has a real twin now, not a copy.
  'login codes are being accepted and then not delivered',
  'undelivered login codes are not being counted',
  'the pipeline cannot write to its database',
  'a failed document kept its unredacted copy',
  'a document kept text we said we would delete',
  'a parent asked us to delete their records and we did not',
  'an old IEP was not cleaned up after a replacement',
  'a family got English only: a requested translation was left out',
  // Account creation lives in the auth send function now (the signup endpoint
  // and its four alarms are gone); these two are fed by markers it and
  // /auth/start still log.
  'new accounts may be reachable by whoever created them',
  'the signup bot check is switched off',
  // The alerting path watching itself, both halves of it.
  'alerts are not reaching the formatter',
  'the daily health brief is failing',
];

/**
 * Alarms on ACCOUNT-level series: SNS spend, SNS delivery failures, and the
 * spend cap, which is account-wide by definition. Created once, in
 * production. A staging copy watches the same series, fires at the same
 * moment, and put the same "1 problem" into both daily briefs for three
 * weeks, from a $25 month-to-date alarm that could not clear until the 1st.
 */
const PROD_ONLY_ALARM_SUFFIXES = [
  'the SMS provider is rejecting login codes',
  'the monthly SMS cap is reached and login codes are being binned',
  'SMS spend is climbing fast: an abuse run may be under way',
  'SMS spend is past 80% of the monthly cap',
];

/**
 * The markers create-auth-challenge logs, and the metric each one feeds.
 *
 * These strings are a contract across two languages: the lambda emits them
 * and a metric filter counts them, and nothing else connects the two. Reword
 * one end and the alarm goes quiet while every test still passes, which is
 * the failure mode this pins shut. The lambda side is pinned in
 * test/lambdas/phone-otp-auth/create-auth-challenge.test.js.
 */
const SMS_MARKERS: [string, string][] = [
  ['SMS_REFUSED_DESTINATION', 'SmsRefusedDestination'],
  ['SMS_BUDGET_EXHAUSTED', 'SmsBudgetExhausted'],
  ['SMS_SEND_FAILED', 'SmsSendFailed'],
];

/**
 * The same contract, for account creation.
 *
 * SIGNUP_ORPHANED is logged by auth-dispatch (pinned in
 * test/lambdas/phone-otp-auth/auth-dispatch.test.js) and TURNSTILE_NOT_CONFIGURED
 * by turnstile.js through /auth/start. SIGNUP_REFUSED and SIGNUP_FAILED had
 * only one emitter, the deleted signup endpoint, so their filters went with it.
 */
const SIGNUP_MARKERS: [string, string][] = [
  ['SIGNUP_ORPHANED', 'SignupOrphaned'],
  ['TURNSTILE_NOT_CONFIGURED', 'TurnstileNotConfigured'],
];

function synth(environment: string): Template {
  const saved = process.env.ENVIRONMENT;
  process.env.ENVIRONMENT = environment;
  process.env.JSII_DEPRECATED = 'quiet';
  try {
    /* eslint-disable @typescript-eslint/no-var-requires */
    const { GenAiMvpStack } = require('../../lib/gen-ai-mvp-stack');
    const { stackName } = require('../../lib/constants');
    /* eslint-enable @typescript-eslint/no-var-requires */
    const app = new App({ context: { 'aws:cdk:bundling-stacks': [] } });
    return Template.fromStack(new GenAiMvpStack(app, stackName, {}));
  } finally {
    process.env.ENVIRONMENT = saved;
  }
}

/**
 * The namespace an environment's custom metrics must live in. Spelled out
 * here rather than imported from lib/tags.ts, so a change to the helper that
 * put staging back on prod's series fails this file instead of agreeing with it.
 */
function ns(environment: string, area: 'Auth' | 'Email' | 'Logs' | 'Pipeline'): string {
  return environment === 'production' ? `AI-IEP/${area}` : `AI-IEP/${area}/staging`;
}

/** All alarms in the template as plain property objects. */
function alarmsOf(template: Template): Record<string, any>[] {
  return Object.values(template.findResources('AWS::CloudWatch::Alarm')).map(
    (r: any) => r.Properties,
  );
}

describe.each([
  ['staging', 'a-iep-alarms-staging', 'a-iep-alerts-staging', 'a-iep-staging '],
  ['production', 'a-iep-alarms', 'a-iep-alerts', 'a-iep '],
])('outage alerting (%s)', (environment, expectedTopicName, expectedAlertTopicName, namePrefix) => {
  let template: Template;
  let alarms: Record<string, any>[];

  beforeAll(() => {
    template = synth(environment);
    alarms = alarmsOf(template);
  }, 180_000);

  test('both topics exist: alarms in, readable alerts out', () => {
    template.hasResourceProperties('AWS::SNS::Topic', { TopicName: expectedTopicName });
    template.hasResourceProperties('AWS::SNS::Topic', { TopicName: expectedAlertTopicName });
  });

  // The formatter is what turns "Threshold Crossed: 1 datapoint [4.0]" into a
  // sentence. If it stops being subscribed, alarms fire into a topic nobody
  // reads and Slack goes quiet during an outage.
  test('the formatter is subscribed to the raw alarm topic', () => {
    template.hasResourceProperties('AWS::SNS::Subscription', {
      Protocol: 'lambda',
      TopicArn: Match.objectLike({ Ref: Match.stringLikeRegexp('.*AlarmTopic.*') }),
    });
  });

  test('the formatter can publish to the alert topic and knows which one', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      Handler: 'handler.lambda_handler',
      Environment: Match.objectLike({
        Variables: Match.objectLike({
          ALERT_TOPIC_ARN: Match.anyValue(),
          ENVIRONMENT: environment === 'production' ? 'prod' : 'dev',
        }),
      }),
    });
  });

  // WHY: a broken formatter breaks every alert while every alarm still fires,
  // which looks exactly like a healthy system. Its own alarms therefore must
  // NOT route through it. Routing them through the formatter would be the
  // canonical alarm that cannot fire.
  //
  // There are two, because "the formatter ran and raised" and "the formatter
  // was never invoked" are different failures with no overlap. The second was
  // added after an audit found nothing at all watched SNS delivery from the
  // alarm topic to the formatter: subscription deleted, invoke permission
  // lost, or SNS giving up retrying would each drop every alert silently,
  // with the formatter's own Errors flat at zero.
  test.each([
    'alerting itself is broken',
    'alerts are not reaching the formatter',
  ])('the "%s" alarm bypasses the formatter', (name) => {
    const selfAlarm = alarms.find((a) => a.AlarmName === `${namePrefix}${name}`);
    expect(selfAlarm).toBeDefined();

    const alertTopicRefs = Object.entries(template.findResources('AWS::SNS::Topic'))
      .filter(([, r]: [string, any]) => r.Properties.TopicName === expectedAlertTopicName)
      .map(([id]) => id);
    expect(alertTopicRefs).toHaveLength(1);

    // Its action points at the alert topic (Chatbot) directly, not the raw one.
    expect(JSON.stringify(selfAlarm!.AlarmActions)).toContain(alertTopicRefs[0]);

    // But its RECOVERY goes back through the formatter, and the asymmetry is
    // deliberate. When this fires the formatter cannot be trusted, so the
    // alert takes the direct route; when it clears the formatter is by
    // definition working, so the recovery can be formatted -- and the
    // formatter's coming-online suppression applies. Without that, first
    // deploy posts a raw card reading "1 datapoint [0.0] was not greater than
    // or equal to the threshold (1.0)" under a green tick, which tells a
    // reader nothing and trains them to skim the channel.
    const rawTopicId = Object.entries(template.findResources('AWS::SNS::Topic'))
      .filter(([, r]: [string, any]) => r.Properties.TopicName === expectedTopicName)
      .map(([id]) => id)[0];
    expect(JSON.stringify(selfAlarm!.OKActions)).toContain(rawTopicId);
  });

  // Every other alarm goes the long way round, through the formatter, so that
  // the message a person reads is the formatted one.
  test('every other alarm routes through the formatter', () => {
    const rawTopicId = Object.entries(template.findResources('AWS::SNS::Topic'))
      .filter(([, r]: [string, any]) => r.Properties.TopicName === expectedTopicName)
      .map(([id]) => id)[0];

    const bypassByDesign = [
      `${namePrefix}alerting itself is broken`,
      `${namePrefix}alerts are not reaching the formatter`,
    ];
    const routedElsewhere = alarms
      .filter((a) => !bypassByDesign.includes(a.AlarmName))
      .filter((a) => !JSON.stringify(a.AlarmActions).includes(rawTopicId))
      .map((a) => a.AlarmName);

    expect(routedElsewhere).toEqual([]);
  });

  test('every expected alarm exists', () => {
    const names = alarms.map((a) => a.AlarmName);
    for (const suffix of EXPECTED_ALARM_SUFFIXES) {
      expect(names).toContain(`${namePrefix}${suffix}`);
    }
  });

  // An alarm with no action is the classic dead check: it goes red on a
  // dashboard nobody opens and never reaches Slack.
  test('every alarm notifies the topic, on both alarm and recovery', () => {
    expect(alarms.length).toBeGreaterThan(0);
    for (const alarm of alarms) {
      expect(alarm.AlarmActions).toBeDefined();
      expect(alarm.AlarmActions).toHaveLength(1);
      // Recovery too: otherwise Slack shows an outage beginning and never ending.
      expect(alarm.OKActions).toHaveLength(1);
    }
  });

  // The description carries the whole alert: environment, severity, symptom,
  // impact, next steps and runbook. Its exact shape is pinned in
  // alert-copy.test.ts; this only guards the two limits that make Slack and
  // CloudFormation reject or cut it. It used to be capped at 250 characters,
  // because it was shown verbatim in Chatbot's raw card. The formatter now
  // parses it, and only the two formatter-bypass alarms still fall back to
  // the raw card (their lead is pinned in alert-copy.test.ts).
  test('every description is present and fits what CloudFormation accepts', () => {
    for (const alarm of alarms) {
      expect(typeof alarm.AlarmDescription).toBe('string');
      expect(alarm.AlarmDescription.length).toBeGreaterThan(100);
      expect(alarm.AlarmDescription.length).toBeLessThanOrEqual(1024);
    }
  });

  test('the sweep heartbeat breaches on missing data, not on a low count alone', () => {
    const heartbeat = alarms.find(
      (a) => a.AlarmName === `${namePrefix}pending-upload sweep has stopped running`,
    );
    expect(heartbeat).toBeDefined();
    // BREACHING is the whole point of this alarm: a stopped rule emits no
    // datapoints at all, and the default MISSING would read as healthy.
    expect(heartbeat!.TreatMissingData).toBe('breaching');
    expect(heartbeat!.ComparisonOperator).toBe('LessThanThreshold');
    expect(heartbeat!.Threshold).toBe(1);
  });

  // Scoped to the pipeline, not to the metric. Every pipeline failure goes
  // through RecordFailure, which logs the RECORD_FAILURE marker that
  // DocumentFailureAlarm counts, and then ends the execution in a Fail state,
  // so ExecutionsFailed moves too, for the same event. An alarm on it would
  // page twice per failed document. (Before the Fail state existed the metric
  // could not move at all, and the pin was there for the opposite reason.)
  // The single-language translation machine has no such marker, so there the
  // same metric is the only signal and is alarmed. Which machine it is, is the
  // whole distinction.
  test('the pipeline is not alarmed on ExecutionsFailed, which would double RECORD_FAILURE', () => {
    const pipelineFailed = alarms.filter(
      (a) =>
        a.MetricName === 'ExecutionsFailed' &&
        JSON.stringify(a.Dimensions ?? []).includes('IEPProcessing'),
    );
    expect(pipelineFailed).toEqual([]);
    // A stuck document is the timeout, which RecordFailure does NOT catch and
    // which therefore has no failed execution or marker of its own.
    expect(alarms.some((a) => a.MetricName === 'ExecutionsTimedOut')).toBe(true);
  });

  // ...and the translation machine IS alarmed on it, because there the
  // executions really do fail.
  test('the translation machine is alarmed on ExecutionsFailed, which does move for it', () => {
    const translationFailed = alarms.filter(
      (a) =>
        a.MetricName === 'ExecutionsFailed' &&
        JSON.stringify(a.Dimensions ?? []).includes('Translation'),
    );
    expect(translationFailed).toHaveLength(1);
  });

  // Pin changed 2026-12-08 from the bare 'RECORD_FAILURE'. An upload that
  // never reached S3 also goes through record_failure (step=PENDING_UPLOAD,
  // from the pending-upload sweep), and counting it here sent whoever was on
  // call to the provider status pages for a parent's phone failing a PUT.
  // Both patterns were run against real marker lines with
  // `aws logs test-metric-filter` before this pin was written.
  const markerFilter = (metricName: string) => {
    const filters = Object.values(template.findResources('AWS::Logs::MetricFilter'))
      .map((r: any) => r.Properties)
      .filter((p: any) => p.MetricTransformations?.[0]?.MetricName === metricName);
    expect(filters).toHaveLength(1);
    expect(filters[0].MetricTransformations[0].MetricNamespace).toBe(ns(environment, 'Pipeline'));
    expect(JSON.stringify(filters[0].LogGroupName)).toContain('DDBServiceFunction');
    return filters[0].FilterPattern as string;
  };

  test('document failures are counted from the record_failure log marker, uploads excluded', () => {
    expect(markerFilter('DocumentFailures')).toBe('"RECORD_FAILURE" -"step=PENDING_UPLOAD"');
  });

  test('an upload that never arrived is counted from the same marker, and only that step', () => {
    expect(markerFilter('UploadsNeverArrived')).toBe('"RECORD_FAILURE" "step=PENDING_UPLOAD"');
  });

  test('an upload that never arrived alarms on its own, at INFO, on every one', () => {
    const upload = alarms.find((a) => a.AlarmName === `${namePrefix}an upload never reached us`);
    expect(upload).toBeDefined();
    expect(upload!.MetricName).toBe('UploadsNeverArrived');
    expect(upload!.Threshold).toBe(1);
    expect(upload!.AlarmDescription).toContain('[INFO]');
    expect(upload!.AlarmDescription).toContain('UPLOAD_FAILED');
    // The document-failure alarm still exists, on its own metric.
    const documents = alarms.find((a) => a.MetricName === 'DocumentFailures');
    expect(documents).toBeDefined();
    expect(documents!.AlarmName).not.toBe(upload!.AlarmName);
  });

  // Deliberately reversed from this alarm's earlier form (which required
  // three failures inside fifteen minutes): the 2026-09-11 password-protected
  // PDF incident was exactly one failure, and a rate threshold is precisely
  // the shape of alarm that cannot fire on exactly one. The product owner
  // chose to accept the resulting noise while upload volume stays low. See
  // DOCUMENT_FAILURE_ALARM_THRESHOLD in monitoring.ts for the one-line
  // change back to a rate if that stops being the right tradeoff.
  test('the document-failure alarm fires on a single failure, by deliberate choice', () => {
    const alarm = alarms.find(
      (a) => a.AlarmName === `${namePrefix}a document failed to process`,
    );
    expect(alarm).toBeDefined();
    expect(alarm!.Threshold).toBe(1);
    expect(alarm!.MetricName).toBe('DocumentFailures');
  });

  // WHY, measured on staging: every pipeline Task retries with MaxAttempts 3,
  // so ONE failing document invokes its step lambda 4 times and records 4
  // Errors. A deliberate failing execution produced exactly 4 datapoints and
  // tripped the original threshold of 2, i.e. a single unreadable PDF from a
  // single parent would have paged the channel as though the stage were down.
  // Raising the retry count without raising this reintroduces that, so the
  // relationship is pinned rather than the number alone.
  test('a single failing document cannot trip a pipeline step alarm', () => {
    const stepAlarms = alarms.filter((a) =>
      String(a.AlarmName).startsWith(`${namePrefix}pipeline step failing:`),
    );
    expect(stepAlarms.length).toBeGreaterThanOrEqual(7);
    for (const alarm of stepAlarms) {
      expect(alarm.MetricName).toBe('Errors');
      // 4 invocations is one document's retries; the alarm must need more.
      expect(alarm.Threshold).toBeGreaterThan(4);
    }
  });

  // WHY: the language-prefs step left the state machine when its decision moved
  // into the OCR step. Its Errors alarm then had no invocations to count, so it
  // could only ever sit at OK and read as a healthy stage the pipeline no longer
  // runs. The alarm was removed with it. The list below is the stages the
  // pipeline actually invokes, so an alarm for a removed stage fails here.
  test('the pipeline step alarms cover exactly the stages the pipeline runs', () => {
    const prefix = `${namePrefix}pipeline step failing: `;
    const stages = alarms
      .map((a) => String(a.AlarmName))
      .filter((name) => name.startsWith(prefix))
      .map((name) => name.slice(prefix.length))
      .sort();
    expect(stages).toEqual([
      'Mistral OCR',
      'PII redaction',
      'delete original',
      'finalize results',
      'orchestrator',
      'parsing agent',
      'translation',
    ]);
  });

  // Signup volume and SMS spend are the two leading indicators of abuse of
  // the phone-signup flow, and the harm lands on families: once SMS delivery
  // stops, no parent can receive a login code until the month rolls over.
  // The spend alarms are pinned in 'SMS spend' below, production only.
  test('a signup flood is alarmed on, well below the SMS cap', () => {
    const surge = alarms.find(
      (a) => a.AlarmName === `${namePrefix}signup flood: someone is abusing the signup form`,
    );
    expect(surge).toBeDefined();
    // Pin changed 2026-10-20 from Invocations. Counting every PreSignUp call
    // paged a staging "flood" that was 32 E2E test accounts on fictional
    // numbers and not one text. The alarm now counts attempts on a
    // destination someone could actually receive a message on.
    expect(surge!.MetricName).toBe('SignupAttemptsReachable');
    expect(surge!.Namespace).toBe(ns(environment, 'Auth'));
    // Organic signup traffic for this service is a small number per day, so
    // the threshold sits far above it and far below an abuse run.
    expect(surge!.Threshold).toBeLessThanOrEqual(50);
  });

  test('the flood metric counts reachable attempts only, from the PreSignUp trigger', () => {
    const filters = Object.values(template.findResources('AWS::Logs::MetricFilter'))
      .map((r: any) => r.Properties)
      .filter((p: any) => p.MetricTransformations?.[0]?.MetricName === 'SignupAttemptsReachable');
    expect(filters).toHaveLength(1);
    expect(filters[0].FilterPattern).toContain('SIGNUP_ATTEMPT');
    expect(filters[0].FilterPattern).toContain('destination=reachable');
    expect(filters[0].FilterPattern).not.toContain('fictional');
    expect(JSON.stringify(filters[0].LogGroupName)).toContain('PreSignUp');
  });

  // The backstop: fictional destinations are excluded from the flood alarm,
  // so a flood of them must still page eventually. It counts every PreSignUp
  // call, set above a full E2E run (32 in 5 minutes on 2026-10-20) and still
  // far below the volume a pool-filling run produces.
  test('total signup volume still has a backstop, above a full E2E run', () => {
    const backstop = alarms.find(
      (a) => a.AlarmName === `${namePrefix}signup volume far above normal, test accounts included`,
    );
    expect(backstop).toBeDefined();
    expect(backstop!.MetricName).toBe('Invocations');
    expect(JSON.stringify(backstop!.Dimensions)).toContain('PreSignUp');
    expect(backstop!.Threshold).toBeGreaterThanOrEqual(100);
    expect(backstop!.Threshold).toBeLessThanOrEqual(500);
  });

  test('account-level SMS alarms exist in production only', () => {
    const names = alarms.map((a) => a.AlarmName);
    for (const suffix of PROD_ONLY_ALARM_SUFFIXES) {
      const count = names.filter((n) => n === `${namePrefix}${suffix}`).length;
      expect([suffix, count]).toEqual([suffix, environment === 'production' ? 1 : 0]);
    }
    // And nothing in staging reads the account spend series under any name.
    if (environment !== 'production') {
      const spendWatchers = alarms.filter((a) =>
        JSON.stringify(a).includes('SMSMonthToDateSpentUSD'));
      expect(spendWatchers).toEqual([]);
    }
  });

  // Every Cognito trigger gets its own alarm: an error in any of them locks
  // families out, and phone signup has already been silently dead for a month
  // once (2026-07).
  // Seven, not six: PostConfirmation joined the set. It rotates a phone
  // signup's client-chosen password, which is the only thing that makes
  // auto-confirming a signup safe, and on failure it disables the account
  // instead. Either outcome costs a parent their account, so it is alarmed
  // like the rest of the login path rather than as an ordinary API lambda.
  test('all seven custom-auth triggers are alarmed at a threshold of one error', () => {
    const authAlarms = alarms.filter((a) =>
      String(a.AlarmName).startsWith(`${namePrefix}login broken:`),
    );
    expect(authAlarms).toHaveLength(7);
    for (const alarm of authAlarms) {
      expect(alarm.Threshold).toBe(1);
      expect(alarm.MetricName).toBe('Errors');
    }
  });

  // Audit finding #6: Cognito's 5-second synchronous trigger budget is fixed
  // and non-adjustable, so a trigger stuck between 6 and 30 seconds fails a
  // parent's sign-in while Lambda Errors stays at zero. This is the alarm
  // that has to catch what Errors cannot.
  test('all seven custom-auth triggers are also alarmed on Duration, with headroom below the 5s wall', () => {
    const durationAlarms = alarms.filter((a) =>
      String(a.AlarmName).startsWith(`${namePrefix}login slow:`),
    );
    expect(durationAlarms).toHaveLength(7);
    for (const alarm of durationAlarms) {
      expect(alarm.MetricName).toBe('Duration');
      expect(alarm.Statistic).toBe('Maximum');
      // Below Cognito's hard, non-adjustable 5000ms budget -- this alarm only
      // means something if it can fire BEFORE that wall -- and comfortably
      // above the 2460ms worst reading production has actually produced, so
      // ordinary jitter cannot false-page.
      expect(alarm.Threshold).toBeLessThan(5000);
      expect(alarm.Threshold).toBeGreaterThan(2460);
    }
  });

  // CustomSmsSender is invoked ASYNCHRONOUSLY by Cognito, so the 5-second
  // synchronous budget these alarms exist to protect never applies to it.
  test('CustomSmsSender carries no Duration alarm: Cognito invokes it asynchronously', () => {
    const offenders = alarms.filter((a) =>
      String(a.AlarmName).startsWith(`${namePrefix}login slow:`) &&
      String(a.AlarmName).includes('CustomSmsSender'),
    );
    expect(offenders).toEqual([]);
  });
});

describe('a deletion that only partly happened', () => {
  // These handlers catch and return an HTTP status, so Errors stays flat.
  // Worse, they used to return 200 'successfully deleted' no matter which
  // steps failed, so a parent could be told their child's records were gone
  // while they were still there. The marker is the only signal.
  //
  // Pinned on the lambda side in test/python/test_user_profile_api.py. The
  // document-delete lambda that used to be the second emitter is gone, so
  // the watched log groups are now the profile handler and the DDB service.
  test('DELETION_INCOMPLETE is counted, but only when it is essential', () => {
    const filters = Object.values(synth('production').findResources('AWS::Logs::MetricFilter'))
      .map((r: any) => r.Properties)
      .filter((p: any) => JSON.stringify(p.MetricTransformations).includes('DeletionIncompleteEssential'));

    // One per watched handler: the account/profile path, and the DDB service,
    // which deletes the child's previous IEP once a re-upload has finished. The floor was 3 while the unrouted
    // document-delete lambda still had its own filter; it was removed with the
    // lambda, so 2 is the real number and the guard against a vanished filter.
    expect(filters.length).toBeGreaterThanOrEqual(2);
    for (const filter of filters) {
      // Both terms, load-bearing: matching the marker alone would page for an
      // orphaned audio file.
      expect(filter.FilterPattern).toContain('DELETION_INCOMPLETE');
      expect(filter.FilterPattern).toContain('essential=yes');
      // And the replaced-document scope is excluded, or one event would page
      // twice: here, and again on its own alarm.
      expect(filter.FilterPattern).toContain('-"scope=replaced-document"');
    }
  });

  // Replacing an IEP deletes the old document AFTER the new one is complete.
  // The new document is already visible by then, so nothing fails visibly when
  // that cleanup does: the marker is the only way anyone learns an old IEP is
  // still in the bucket. Pinned on the lambda side in
  // test/python/test_replaced_documents.py.
  test.each(['production', 'staging'])(
    'the DDB service log group is watched for an unfinished replace-cleanup (%s)', (environment) => {
      const template = synth(environment);
      const replaced = Object.values(template.findResources('AWS::Logs::MetricFilter'))
        .map((r: any) => r.Properties)
        .filter((p: any) => JSON.stringify(p.MetricTransformations).includes('ReplacedDocumentIncomplete'));

      expect(replaced).toHaveLength(1);
      expect(JSON.stringify(replaced[0].LogGroupName)).toContain('DDBService');
      expect(replaced[0].FilterPattern).toContain('DELETION_INCOMPLETE');
      expect(replaced[0].FilterPattern).toContain('"scope=replaced-document"');
      expect(replaced[0].FilterPattern).not.toContain('-"scope=replaced-document"');
      expect(replaced[0].MetricTransformations[0].MetricNamespace).toBe(ns(environment, 'Pipeline'));

      // The old essential metric on the same log group must not also count it.
      const essentialOnDdb = Object.values(template.findResources('AWS::Logs::MetricFilter'))
        .map((r: any) => r.Properties)
        .filter((p: any) => JSON.stringify(p.MetricTransformations).includes('DeletionIncompleteEssential'))
        .filter((p: any) => JSON.stringify(p.LogGroupName).includes('DDBService'));
      for (const filter of essentialOnDdb) {
        expect(filter.FilterPattern).toContain('-"scope=replaced-document"');
      }
    });

  test('one unfinished replace-cleanup is enough to alarm, at critical, with its own words', () => {
    const alarm = Object.values(synth('production').findResources('AWS::CloudWatch::Alarm'))
      .map((r: any) => r.Properties)
      .find((p: any) => String(p.AlarmName).includes('an old IEP was not cleaned up after a replacement'));

    expect(alarm).toBeDefined();
    expect(alarm.Threshold).toBe(1);
    expect(alarm.MetricName).toBe('ReplacedDocumentIncomplete');
    expect(alarm.AlarmDescription).toMatch(/^\[PROD\] \[CRITICAL\] /);
    expect(alarm.AlarmDescription).toContain('the previous one could not be fully deleted');
    expect(alarm.AlarmDescription).not.toContain('asked us to delete');
  });

  test('one incomplete deletion is enough to alarm, at critical', () => {
    const alarm = Object.values(synth('production').findResources('AWS::CloudWatch::Alarm'))
      .map((r: any) => r.Properties)
      .find((p: any) => String(p.AlarmName).includes('asked us to delete their records'));

    expect(alarm).toBeDefined();
    expect(alarm.Threshold).toBe(1);
    expect(alarm.AlarmDescription).toMatch(/^\[PROD\] \[CRITICAL\] /);
  });
});

describe('OCR text that should have been deleted and was not', () => {
  // Neither existing signal reaches this. The pipeline's PurgeRedactedOCR
  // task catches into a Pass state on purpose, so a finished document is not
  // marked failed over a cleanup problem -- but the DDB service returns 500
  // rather than raising, so that Catch never fires and the run ends green
  // either way. And the DDB service alarm needs five occurrences in fifteen
  // minutes, while one failed purge logs exactly once.
  //
  // Pinned on the lambda side in test/python/test_ddb_service.py.
  test('OCR_PURGE_FAILED is counted into its own metric', () => {
    for (const environment of ['production', 'staging']) {
      synth(environment).hasResourceProperties('AWS::Logs::MetricFilter', {
        FilterPattern: 'OCR_PURGE_FAILED',
        MetricTransformations: Match.arrayWith([
          Match.objectLike({
            MetricName: 'OcrPurgeFailed',
            MetricNamespace: ns(environment, 'Pipeline'),
          }),
        ]),
      });
    }
  });

  test('one document is enough to alarm, at critical', () => {
    const alarm = Object.values(synth('production').findResources('AWS::CloudWatch::Alarm'))
      .map((r: any) => r.Properties)
      .find((p: any) => String(p.AlarmName).includes('kept text we said we would delete'));

    expect(alarm).toBeDefined();
    expect(alarm.Threshold).toBe(1);
    expect(alarm.AlarmDescription).toMatch(/^\[PROD\] \[CRITICAL\] /);
  });
});

describe('unredacted copies surviving a failed document', () => {
  // The purge that backs "a FAILED document retains no unredacted artifacts"
  // is deliberately best-effort, because recording the failure matters more
  // and must not be masked by a cleanup problem. That makes this marker the
  // only way anyone finds out, and its previous form was a plain print
  // matching no filter: a child's raw OCR could sit in S3 indefinitely with
  // the document marked FAILED and nothing anywhere saying so.
  //
  // Pinned on the lambda side in test/python/test_ddb_service.py.
  test('UNREDACTED_ARTIFACTS_RETAINED is counted into its own metric', () => {
    for (const environment of ['production', 'staging']) {
      synth(environment).hasResourceProperties('AWS::Logs::MetricFilter', {
        FilterPattern: 'UNREDACTED_ARTIFACTS_RETAINED',
        MetricTransformations: Match.arrayWith([
          Match.objectLike({
            MetricName: 'UnredactedArtifactsRetained',
            MetricNamespace: ns(environment, 'Pipeline'),
          }),
        ]),
      });
    }
  });

  // Unlike a failed write there is no benign volume of this: every occurrence
  // is one child's records that should no longer exist.
  test('a single surviving copy is enough to alarm, at critical', () => {
    const alarm = Object.values(synth('production').findResources('AWS::CloudWatch::Alarm'))
      .map((r: any) => r.Properties)
      .find((p: any) => String(p.AlarmName).includes('kept its unredacted copy'));

    expect(alarm).toBeDefined();
    expect(alarm.Threshold).toBe(1);
    expect(alarm.AlarmDescription).toMatch(/^\[PROD\] \[CRITICAL\] /);
  });
});

describe('account creation is watched at all', () => {
  // The marker filters behind the two surviving account-creation alarms. This
  // describe block exists so that a change dropping either fails here.
  test.each(SIGNUP_MARKERS)('%s is counted into %s', (marker, metricName) => {
    for (const environment of ['production', 'staging']) {
      synth(environment).hasResourceProperties('AWS::Logs::MetricFilter', {
        FilterPattern: marker,
        MetricTransformations: Match.arrayWith([
          Match.objectLike({ MetricName: metricName, MetricNamespace: ns(environment, 'Auth') }),
        ]),
      });
    }
  });

  // An account created but not secured is reachable by whoever created it,
  // which is the hole the PostConfirmation rotation closed for the ~1,030
  // accounts of the 2026-09-09 run. One is enough.
  test('one unsecured account is enough to alarm', () => {
    const alarm = Object.values(synth('production').findResources('AWS::CloudWatch::Alarm'))
      .map((r: any) => r.Properties)
      .find((p: any) => String(p.AlarmName).includes('reachable by whoever created them'));

    expect(alarm).toBeDefined();
    expect(alarm.Threshold).toBe(1);
  });

  // The deleted signup endpoint must leave nothing behind: no alarm, no
  // metric filter on its log group, no daily-brief entry.
  test('nothing of the retired signup endpoint remains in monitoring', () => {
    for (const environment of ['production', 'staging']) {
      const template = synth(environment);
      const alarmNames = Object.values(template.findResources('AWS::CloudWatch::Alarm'))
        .map((r: any) => String(r.Properties.AlarmName));
      expect(alarmNames.filter((n) => /^signup (broken|throttled)|^sign-ups are being refused/.test(n))).toEqual([]);
      for (const marker of ['SIGNUP_REFUSED', 'SIGNUP_FAILED']) {
        const filters = Object.values(template.findResources('AWS::Logs::MetricFilter'))
          .filter((r: any) => r.Properties.FilterPattern === marker);
        expect(filters).toEqual([]);
      }
      expect(JSON.stringify(template.findResources('AWS::SSM::Parameter')))
        .not.toContain('the only way to create an account');
    }
  });
});

describe('the SMS send path is watched through log markers', () => {
  // Lambda Errors cannot see any of this: create-auth-challenge reports a
  // failed send through the challenge parameter rather than raising, so its
  // error count stays at zero through a total delivery outage.
  test.each(SMS_MARKERS)('%s is counted into %s', (marker, metricName) => {
    for (const environment of ['production', 'staging']) {
      const template = synth(environment);
      template.hasResourceProperties('AWS::Logs::MetricFilter', {
        FilterPattern: marker,
        MetricTransformations: Match.arrayWith([
          Match.objectLike({ MetricName: metricName, MetricNamespace: ns(environment, 'Auth') }),
        ]),
      });
    }
  });

  test('a single refused destination does not page, a run does', () => {
    const template = synth('production');
    const alarms = Object.values(template.findResources('AWS::CloudWatch::Alarm'))
      .map((r: any) => r.Properties)
      .filter((p: any) => String(p.AlarmName).includes('numbers we do not serve'));

    expect(alarms).toHaveLength(1);
    // A parent mistyping a country code is possible; one of those must not
    // wake anyone, and an abuse run produces these in bulk.
    expect(alarms[0].Threshold).toBeGreaterThan(1);
  });

  test('a refused parent or an undelivered code alarms on the first occurrence', () => {
    const template = synth('production');
    const byName = (needle: string) =>
      Object.values(template.findResources('AWS::CloudWatch::Alarm'))
        .map((r: any) => r.Properties)
        .find((p: any) => String(p.AlarmName).includes(needle));

    // Unlike a refused destination, both of these mean a real parent was
    // already turned away, so there is no benign volume to tolerate.
    expect(byName('the sending limit is reached').Threshold).toBe(1);
    expect(byName('are not being delivered').Threshold).toBe(1);
  });
});

describe('the daily brief', () => {
  // Alarms answer "did something break". They cannot answer "is anything
  // still happening", and a component that stops being invoked raises no
  // errors, so every alarm stays green while nothing works. The brief is
  // what makes silence from this system mean something.
  test('it runs once a day, on a schedule', () => {
    for (const environment of ['production', 'staging']) {
      const template = synth(environment);
      template.hasResourceProperties('AWS::Events::Rule', Match.objectLike({
        ScheduleExpression: 'cron(0 13 * * ? *)',
        State: 'ENABLED',
      }));
    }
  });

  test('it can read metrics and alarm state, and change neither', () => {
    const template = synth('production');
    const statements = Object.values(template.findResources('AWS::IAM::Policy'))
      .flatMap((p: any) => p.Properties.PolicyDocument.Statement as any[]);
    const briefStatements = statements.filter((st) =>
      JSON.stringify(st.Action).includes('cloudwatch:GetMetricData'),
    );
    expect(briefStatements.length).toBeGreaterThan(0);

    for (const st of briefStatements) {
      const actions = ([] as string[]).concat(st.Action);
      // Read-only. It reports on alarms; it must never be able to silence one.
      expect(actions.every((a) => a === 'cloudwatch:GetMetricData'
        || a === 'cloudwatch:DescribeAlarms')).toBe(true);
    }
  });

  // The manifest lives in Parameter Store, not an environment variable:
  // Lambda caps all environment variables at 4KB combined and this one
  // measured past it, taking a staging deploy down after CI went green.
  test('every monitored component reaches the brief with a purpose', () => {
    const template = synth('production');
    const parameters = Object.values(template.findResources('AWS::SSM::Parameter'))
      .map((r: any) => r.Properties)
      .filter((p: any) => String(p.Name ?? '').includes('daily-brief'));
    expect(parameters).toHaveLength(1);

    // The manifest embeds function-name tokens, so it synthesizes as an
    // Fn::Join. Rebuilding it with the tokens replaced by a placeholder
    // checks the property that matters: that what the lambda reads at
    // runtime is well-formed JSON, tokens and all.
    const raw = parameters[0].Value;
    const joined = typeof raw === 'string'
      ? raw
      : (raw['Fn::Join'][1] as any[])
          .map((part) => (typeof part === 'string' ? part : 'resolved-name'))
          .join(raw['Fn::Join'][0]);
    const manifest = JSON.parse(joined);

    // Pipeline, auth triggers and API handlers: every lambda a parent's
    // experience depends on.
    expect(manifest.length).toBeGreaterThanOrEqual(20);
    for (const component of manifest) {
      // A line without a purpose is decoration: "0 runs" cannot be judged
      // without knowing whether the thing was meant to run.
      expect(component.purpose.length).toBeGreaterThan(10);
      expect(component.label.length).toBeGreaterThan(0);
    }
  });

  // Staging and production share an account, so the name prefix is the only
  // thing stopping a staging brief reporting production's alarms.
  test('the brief only reports its own environment alarms', () => {
    const prefixes = ['production', 'staging'].map((environment) => {
      const template = synth(environment);
      const fn = Object.values(template.findResources('AWS::Lambda::Function'))
        .map((r: any) => r.Properties)
        .find((p: any) => String(p.Description).includes('daily A-IEP health brief'));
      return fn.Environment.Variables.ALARM_PREFIX;
    });
    expect(prefixes[0]).not.toEqual(prefixes[1]);
    expect(prefixes[1]).toContain('staging');
  });
});

// CloudWatch caps an alarm period at 86,400 seconds. Above that it cannot
// aggregate the metric, so the alarm sees no datapoints; combined with
// treatMissingData BREACHING that produces an alarm which is permanently red
// and permanently wrong, whatever the thing it watches is doing. A 26-hour
// heartbeat shipped exactly that, and nothing in CI knew: CloudFormation
// accepts the template and CloudWatch accepts the alarm.
describe('alarm periods are ones CloudWatch can actually evaluate', () => {
  const CLOUDWATCH_MAX_PERIOD_SECONDS = 86_400;

  test.each(['production', 'staging'])('%s', (environment) => {
    const alarms = Object.entries(synth(environment).findResources('AWS::CloudWatch::Alarm'));
    expect(alarms.length).toBeGreaterThan(0);

    const tooLong = alarms
      .map(([logicalId, resource]) => ({
        logicalId,
        period: (resource as any).Properties.Period,
        // Metric-math alarms carry the period on each member metric instead.
        memberPeriods: ((resource as any).Properties.Metrics ?? [])
          .map((m: any) => m.MetricStat?.Period)
          .filter(Boolean),
      }))
      .filter((a) =>
        (a.period ?? 0) > CLOUDWATCH_MAX_PERIOD_SECONDS ||
        a.memberPeriods.some((p: number) => p > CLOUDWATCH_MAX_PERIOD_SECONDS));

    expect(tooLong).toEqual([]);
  });

  // The other half of the same limit: period x evaluationPeriods is the
  // window CloudWatch looks at, and it may not exceed a day either.
  test.each(['production', 'staging'])('%s evaluation windows', (environment) => {
    const alarms = Object.entries(synth(environment).findResources('AWS::CloudWatch::Alarm'));

    const tooWide = alarms
      .map(([logicalId, resource]) => {
        const props = (resource as any).Properties;
        const period = props.Period
          ?? (props.Metrics ?? []).map((m: any) => m.MetricStat?.Period).find(Boolean)
          ?? 0;
        return { logicalId, window: period * (props.EvaluationPeriods ?? 1) };
      })
      .filter((a) => a.window > CLOUDWATCH_MAX_PERIOD_SECONDS);

    expect(tooWide).toEqual([]);
  });
});

describe('undelivered login codes', () => {
  // This pin was wrong, and it is corrected here rather than deleted.
  //
  // It asserted that NO alarm watches AWS/SNS NumberOfNotificationsFailed, on
  // the reasoning that SNS does not emit that metric when a direct publish is
  // dropped at the account spend cap. The account's own data says otherwise:
  // SNS recorded 390 failures in the 19:00 hour on 2026-09-09 and 392 across
  // the day, under PhoneNumber=PhoneNumberDirect. The metric moved exactly
  // when it should have.
  //
  // What was actually broken was the DIMENSION. The original alarm queried
  // the metric with no dimensions at all, and that series has never had a
  // single datapoint. So the fix was one dimension, not a replacement, and
  // the correct assertion is not "no such alarm" but "no such alarm on the
  // empty series".
  test('the delivery-failure metric alarm names a dimension that exists', () => {
    // Two alarms share this metric name: SMS delivery (below) and alert
    // delivery from the alarm topic to the formatter. Both are dimensioned,
    // and a zero-dimension one is the bug, so assert on the whole set.
    const alarms = Object.values(synth('production').findResources('AWS::CloudWatch::Alarm'))
      .map((r: any) => r.Properties)
      .filter((p: any) => p.MetricName === 'NumberOfNotificationsFailed');

    expect(alarms.length).toBeGreaterThan(0);
    for (const alarm of alarms) {
      // Load-bearing: without a dimension the alarm watches a series with no
      // data and sits green through a total outage, which is what it did.
      expect(alarm.Dimensions).toBeDefined();
      expect(alarm.Dimensions.length).toBeGreaterThan(0);
    }

    const sms = alarms.find((p: any) => String(p.AlarmName).includes('SMS provider is rejecting'));
    expect(sms.Dimensions).toEqual([
      { Name: 'PhoneNumber', Value: 'PhoneNumberDirect' },
    ]);
  });

  const failureLogGroup = 'DirectPublishToPhoneNumber/Failure';

  const subscriptionsOnFailureLog = (environment: string) =>
    Object.values(synth(environment).findResources('AWS::Logs::SubscriptionFilter'))
      .map((r: any) => r.Properties)
      .filter((p: any) => JSON.stringify(p.LogGroupName).includes(failureLogGroup));

  const smsAlarm = (fragment: string, environment = 'production') =>
    Object.values(synth(environment).findResources('AWS::CloudWatch::Alarm'))
      .map((r: any) => r.Properties)
      .find((p: any) => String(p.AlarmName).includes(fragment));

  const smsFilterPattern = (metricName: string, environment = 'production') =>
    Object.values(synth(environment).findResources('AWS::Logs::MetricFilter'))
      .map((r: any) => r.Properties)
      .filter((p: any) => JSON.stringify(p.MetricTransformations).includes(`"${metricName}"`))
      .map((p: any) => p.FilterPattern as string);

  // Two independent signals, kept deliberately. The metric needs no ops step;
  // the log carries the REASON but only exists where delivery-status logging
  // is switched on. Neither subsumes the other, and this alarm has already
  // been wrong twice.
  //
  // The log is now read through a subscription, not a metric filter, because
  // a metric filter can only count the account: it paged production for
  // staging's codes and gave staging nothing. One per stack, so each can
  // attribute its own.
  test.each(['production', 'staging'])('%s subscribes its classifier to the delivery log', (environment) => {
    const template = synth(environment);
    const subscriptions = subscriptionsOnFailureLog(environment);
    expect(subscriptions).toHaveLength(1);

    const classifierId = Object.entries(template.findResources('AWS::Lambda::Function'))
      .filter(([, r]: [string, any]) =>
        String(r.Properties.Description).includes('Attributes undelivered SMS'))
      .map(([id]) => id);
    expect(classifierId).toHaveLength(1);
    expect(JSON.stringify(subscriptions[0].DestinationArn)).toContain(classifierId[0]);
  });

  // The metric filter it replaced counted every account-wide failure into
  // one series. Leaving it in place would page production on staging's codes
  // exactly as before, next to the attributed alarm.
  test('the account-wide delivery-failure metric filter is gone', () => {
    for (const environment of ['production', 'staging']) {
      expect(smsFilterPattern('SmsDeliveryFailed', environment)).toEqual([]);
    }
  });

  // Threshold 1 belongs to the CAP, not to delivery failures generally. The
  // cap is account-wide: the first parent it drops means every other parent
  // is already locked out, so there is genuinely no benign volume here.
  test('one code dropped at the spend cap is enough to alarm', () => {
    const alarm = smsAlarm('monthly SMS cap is reached');

    expect(alarm).toBeDefined();
    expect(alarm.Threshold).toBe(1);
    expect(alarm.AlarmDescription).toMatch(/^\[PROD\] \[CRITICAL\] /);
  });

  // The counterpart. This one has routine benign volume -- landlines, dead
  // handsets, abuse signups on unroutable numbers -- so paging on a single
  // record made a critical alarm out of one parent's broken phone.
  test('a lone undelivered code is counted but does not page', () => {
    const alarm = smsAlarm('accepted and then not delivered');

    expect(alarm).toBeDefined();
    expect(alarm.Threshold).toBeGreaterThan(1);
    expect(alarm.AlarmDescription).not.toMatch(/^\[PROD\] \[CRITICAL\] /);
  });

  // The attribution is the dimension. An alarm on the undimensioned series
  // reads something nothing writes any more, and one on the other stack's
  // dimension alarms on the wrong environment's codes.
  test.each([
    ['production', 'prod'],
    ['staging', 'dev'],
  ])('%s alarms on its own undelivered codes only', (environment, envValue) => {
    const alarm = smsAlarm('accepted and then not delivered', environment);

    expect(alarm).toBeDefined();
    expect(alarm.Namespace).toBe(ns(environment, 'Auth'));
    expect(alarm.MetricName).toBe('SmsDeliveryFailed');
    expect(alarm.Dimensions).toEqual([{ Name: 'Environment', Value: envValue }]);

    const fn = Object.values(synth(environment).findResources('AWS::Lambda::Function'))
      .map((r: any) => r.Properties)
      .find((p: any) => String(p.Description).includes('Attributes undelivered SMS'));
    // The lambda must write the value the alarm reads.
    expect(fn.Environment.Variables.ENVIRONMENT).toBe(envValue);
    expect(fn.Environment.Variables.METRIC_NAMESPACE).toBe(ns(environment, 'Auth'));
  });

  // The regression test for the 2026-09-16 false page.
  //
  // Cognito sends a validation SMS to a fixed number on UpdateUserPool and
  // SetUserPoolMfaConfig, and it never delivers. CloudFormation makes both
  // calls on any deploy that re-applies the pool's SMS settings, so the
  // single unfiltered filter turned every such deploy into two FAILURE
  // records and a critical page. No parent was ever involved.
  //
  // Asserted on both paths, because an exclusion on only one of them still
  // pages: the quota half is the critical one.
  test('Cognito SMS-config validation is excluded from both paths', () => {
    const patterns = [
      ...smsFilterPattern('SmsQuotaExhausted'),
      ...subscriptionsOnFailureLog('production').map((p: any) => p.FilterPattern),
    ];

    expect(patterns).toHaveLength(2);
    for (const pattern of patterns) {
      expect(pattern).toContain('$.delivery.destination != "+12064350128"');
    }
  });

  // The two paths must partition the failures, not overlap and not leave a
  // gap: the same record counted twice double-pages, and a record matching
  // neither is an outage nobody hears about. Verified against 31 real records
  // with the CloudWatch test-metric-filter API: 13 quota, 6 delivery, 12
  // validation, 31 total.
  test('quota and delivery failures are split, and the split is exhaustive', () => {
    const [quota] = smsFilterPattern('SmsQuotaExhausted');
    const [delivery] = subscriptionsOnFailureLog('production').map((p: any) => p.FilterPattern);

    // Same field, opposite comparison, identical value: that is what makes
    // the two exhaustive over $.status = FAILURE.
    expect(quota).toContain('$.delivery.providerResponse = "No quota left for account*"');
    expect(delivery).toContain('$.delivery.providerResponse != "No quota left for account*"');
    for (const pattern of [quota, delivery]) {
      expect(pattern).toContain('$.status = "FAILURE"');
    }
  });

  // The cap is account-wide, so its filter reads the shared group once. A
  // filter in each stack would count every capped code twice.
  test('the quota filter is created once, in production only', () => {
    expect(smsFilterPattern('SmsQuotaExhausted', 'production')).toHaveLength(1);
    expect(smsFilterPattern('SmsQuotaExhausted', 'staging')).toHaveLength(0);
  });
});

describe('the SMS failure classifier', () => {
  const classifierOf = (template: Template) => {
    const [[logicalId, resource]] = Object.entries(template.findResources('AWS::Lambda::Function'))
      .filter(([, r]: [string, any]) =>
        String(r.Properties.Description).includes('Attributes undelivered SMS'));
    return { logicalId, props: (resource as any).Properties };
  };

  const statementsFor = (template: Template, roleArn: any) => {
    const roleId = roleArn['Fn::GetAtt'][0];
    return Object.values(template.findResources('AWS::IAM::Policy'))
      .map((r: any) => r.Properties)
      .filter((p: any) => JSON.stringify(p.Roles).includes(roleId))
      .flatMap((p: any) => p.PolicyDocument.Statement as any[]);
  };

  // This stack's sender log groups, by the LogRetention resources that own
  // their names: that is what the ARNs and the env var reference.
  const senderIds = (template: Template) =>
    Object.keys(template.toJSON().Resources)
      .filter((id) => /(CreateAuthChallengeFunction|CustomSmsSenderFunction)LogRetention/.test(id));

  test.each(['production', 'staging'])('%s: runtime and environment', (environment) => {
    const { props } = classifierOf(synth(environment));
    expect(props.Runtime).toBe('python3.12');
    expect(props.Handler).toBe('handler.lambda_handler');
    expect(props.Environment.Variables.COGNITO_SMS_VALIDATION_NUMBER).toBe('+12064350128');
    expect(props.Environment.Variables.SMS_QUOTA_PROVIDER_RESPONSE).toBe('No quota left for account');
    // Bounded, so both stacks together cannot exhaust the account's shared
    // FilterLogEvents rate during a burst.
    expect(props.ReservedConcurrentExecutions).toBeLessThanOrEqual(2);
  });

  // Least privilege, and the property that makes per-stack attribution
  // honest: a stack can read its own senders' logs and nothing else. A
  // wildcard would let staging's classifier find production's ids and count
  // them as its own.
  test.each([
    ['production', 1],
    ['staging', 2],
  ])('%s: it can search only its own senders\' logs', (environment, expectedSenders) => {
    const template = synth(environment);
    const { props } = classifierOf(template);
    const statements = statementsFor(template, props.Role);

    const search = statements.filter((st) =>
      ([] as string[]).concat(st.Action).includes('logs:FilterLogEvents'));
    const resources = search.flatMap((st) => ([] as any[]).concat(st.Resource));
    expect(resources.length).toBe(expectedSenders);
    for (const resource of resources) {
      expect(resource).not.toBe('*');
      expect(JSON.stringify(resource)).toContain('log-group:');
    }

    // Every resource names one of THIS stack's sender functions.
    const senders = senderIds(template);
    expect(senders).toHaveLength(expectedSenders);
    for (const sender of senders) {
      expect(resources.some((r) => JSON.stringify(r).includes(sender))).toBe(true);
    }
    // The env var the lambda searches is the same set.
    const groups = JSON.stringify(props.Environment.Variables.SENDER_LOG_GROUPS);
    for (const sender of senders) {
      expect(groups).toContain(sender);
    }

    // No other logs permission at all: it must not be able to read, write
    // or delete any log group.
    const otherLogs = statements
      .flatMap((st) => ([] as string[]).concat(st.Action))
      .filter((a) => a.startsWith('logs:') && a !== 'logs:FilterLogEvents');
    expect(otherLogs).toEqual([]);
  });

  test('it can write metrics only into its own namespace', () => {
    const template = synth('production');
    const { props } = classifierOf(template);
    const put = statementsFor(template, props.Role).filter((st) =>
      ([] as string[]).concat(st.Action).includes('cloudwatch:PutMetricData'));

    expect(put).toHaveLength(1);
    expect(put[0].Condition).toEqual({
      StringEquals: { 'cloudwatch:namespace': 'AI-IEP/Auth' },
    });
  });
});

describe('SMS spend', () => {
  /* eslint-disable @typescript-eslint/no-var-requires */
  const {
    SMS_MONTHLY_LIMIT_USD,
    SMS_NEAR_CAP_FRACTION,
    SMS_SPEND_VELOCITY_ALARM_USD_PER_HOUR,
  } = require('../../lib/chatbot-api/monitoring/monitoring');
  /* eslint-enable @typescript-eslint/no-var-requires */

  const spendAlarm = (fragment: string) =>
    Object.values(synth('production').findResources('AWS::CloudWatch::Alarm'))
      .map((r: any) => r.Properties)
      .find((p: any) => String(p.AlarmName).includes(fragment));

  // Velocity, not level: the series is month-cumulative, so a fixed level
  // below the cap fires once and stays red until the 1st whatever happens.
  test('an abuse run is caught by the rate of spend, and the alarm clears itself', () => {
    const alarm = spendAlarm('SMS spend is climbing fast');
    expect(alarm).toBeDefined();

    const [expression] = alarm.Metrics.filter((m: any) => m.Expression);
    const [spend] = alarm.Metrics.filter((m: any) => m.MetricStat);
    expect(expression.Expression).toMatch(/^RATE\(\w+\) \* 3600$/);
    expect(expression.Expression).toContain(spend.Id);
    expect(spend.MetricStat.Metric.Namespace).toBe('AWS/SNS');
    expect(spend.MetricStat.Metric.MetricName).toBe('SMSMonthToDateSpentUSD');
    // No dimensions: the only series this metric has.
    expect(spend.MetricStat.Metric.Dimensions).toBeUndefined();

    expect(alarm.Threshold).toBe(SMS_SPEND_VELOCITY_ALARM_USD_PER_HOUR);
    // Strictly greater than a positive number: the month reset drops spend
    // to zero, which is a large NEGATIVE rate, and must not page.
    expect(alarm.ComparisonOperator).toBe('GreaterThanThreshold');
    expect(alarm.Threshold).toBeGreaterThan(0);
    // Self-clearing: no data (and no new spend) reads as not breaching.
    expect(alarm.TreatMissingData).toBe('notBreaching');
    expect(alarm.AlarmDescription).toMatch(/^\[PROD\] \[CRITICAL\] /);
  });

  // The 2026-09-09 attack ran at about $590 an hour and a normal week spends
  // about $0.15. The threshold must sit between them with room either side.
  test('the velocity threshold sits far between normal traffic and the attack', () => {
    expect(SMS_SPEND_VELOCITY_ALARM_USD_PER_HOUR).toBeGreaterThanOrEqual(1);
    expect(SMS_SPEND_VELOCITY_ALARM_USD_PER_HOUR).toBeLessThanOrEqual(10);
  });

  test('the level alarm sits at a fraction of the real cap, below it', () => {
    const alarm = spendAlarm('of the monthly cap');
    expect(alarm).toBeDefined();
    expect(alarm.Namespace).toBe('AWS/SNS');
    expect(alarm.MetricName).toBe('SMSMonthToDateSpentUSD');
    expect(alarm.Threshold).toBe(SMS_MONTHLY_LIMIT_USD * SMS_NEAR_CAP_FRACTION);
    // At the cap login is ALREADY down and stays down until the month rolls
    // over, so an alarm at the cap reports a finished outage.
    expect(alarm.Threshold).toBeLessThan(SMS_MONTHLY_LIMIT_USD);
    expect(SMS_NEAR_CAP_FRACTION).toBeGreaterThan(0.5);
    expect(SMS_NEAR_CAP_FRACTION).toBeLessThan(1);
  });
});

// An event-count alarm clears when a quiet window passes, not when anything
// is fixed. The formatter words those recoveries as "no new failures", keyed
// on the `Recovery: quiet` line in the description; pinned here so a new SMS
// alarm, or a reworded one, cannot quietly go back to announcing "Resolved".
describe('failure-count alarms carry the marker the formatter reads', () => {
  test.each([
    'the SMS provider is rejecting login codes',
    'the monthly SMS cap is reached',
    'accepted and then not delivered',
    'login codes are not being delivered',
    'a document failed to process',
  ])('"%s"', (fragment) => {
    const alarm = Object.values(synth('production').findResources('AWS::CloudWatch::Alarm'))
      .map((r: any) => r.Properties)
      .find((p: any) => String(p.AlarmName).includes(fragment));
    expect(alarm).toBeDefined();
    expect(alarm.AlarmDescription).toMatch(/^Recovery: quiet$/m);
  });

  // The other direction: a heartbeat or a level alarm clearing IS a
  // recovery, and "no further failures" would be wrong under it.
  test.each([
    'pending-upload sweep has stopped running',
    'of the monthly cap',
    'SMS spend is climbing fast',
  ])('not "%s"', (fragment) => {
    const alarm = Object.values(synth('production').findResources('AWS::CloudWatch::Alarm'))
      .map((r: any) => r.Properties)
      .find((p: any) => String(p.AlarmName).includes(fragment));
    expect(alarm).toBeDefined();
    expect(alarm.AlarmDescription).not.toMatch(/^Recovery: quiet$/m);
  });
});

// Staging and prod share one account and region. A log metric filter cannot
// stamp a literal Environment dimension, so the only separation is the
// namespace. On 2026-10-01 both stacks wrote AI-IEP/Pipeline, and thirteen
// staging test runs paged prod's "a failed document kept its unredacted copy"
// (and two more prod alarms) with nothing wrong in prod. 20 of the 21 prod
// alarms on our own metrics read a series staging also wrote.
describe('staging cannot page prod', () => {
  const seriesWrittenByFilters = (template: Template): Set<string> =>
    new Set(Object.values(template.findResources('AWS::Logs::MetricFilter')).flatMap((r: any) =>
      r.Properties.MetricTransformations.map(
        (m: any) => `${m.MetricNamespace} ${m.MetricName}`)));

  test('no metric series is written by both environments', () => {
    const prod = seriesWrittenByFilters(synth('production'));
    const staging = seriesWrittenByFilters(synth('staging'));

    expect(prod.size).toBeGreaterThan(20);
    expect(staging.size).toBeGreaterThan(20);
    expect([...staging].filter((series) => prod.has(series))).toEqual([]);
  });

  test('no prod alarm reads a series a staging filter writes', () => {
    const staging = seriesWrittenByFilters(synth('staging'));
    const prodAlarms = alarmsOf(synth('production'))
      .filter((a) => String(a.Namespace ?? '').startsWith('AI-IEP/'));

    expect(prodAlarms.length).toBeGreaterThan(20);
    expect(prodAlarms.filter((a) => staging.has(`${a.Namespace} ${a.MetricName}`))
      .map((a) => a.MetricName)).toEqual([]);
  });
});


// A language left out of a finished document is invisible to every other
// alarm: the step and the run both succeed, and the family has English. The
// marker is the only signal, so the filter must read the translation lambda
// and the alarm must fire on a single occurrence.
describe('a requested translation left out of a finished document', () => {
  test.each(['production', 'staging'])('%s counts TRANSLATION_SKIPPED from the translation lambda and pages on one', (environment) => {
    const template = synth(environment);
    const filters = Object.values(template.findResources('AWS::Logs::MetricFilter'))
      .map((r: any) => r.Properties)
      .filter((p: any) => p.FilterPattern === 'TRANSLATION_SKIPPED');
    expect(filters).toHaveLength(1);
    expect(filters[0].MetricTransformations).toEqual([
      expect.objectContaining({ MetricName: 'TranslationSkipped', MetricNamespace: ns(environment, 'Pipeline') }),
    ]);
    expect(JSON.stringify(filters[0].LogGroupName)).toMatch(/TranslateContent/);

    const alarm = alarmsOf(template).find((a) => a.MetricName === 'TranslationSkipped');
    expect(alarm).toBeDefined();
    expect(alarm!.Namespace).toBe(ns(environment, 'Pipeline'));
    expect(alarm!.Threshold).toBe(1);
  });
});
