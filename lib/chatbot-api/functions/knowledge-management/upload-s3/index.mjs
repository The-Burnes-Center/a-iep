// Import necessary modules from AWS SDK for S3 interaction
import { S3Client, PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";

const URL_EXPIRATION_SECONDS = 300;
const BUCKET = process.env.BUCKET;
const IEP_DOCUMENTS_TABLE = process.env.IEP_DOCUMENTS_TABLE;
const USER_PROFILES_TABLE = process.env.USER_PROFILES_TABLE;

// childId is minted as a random UUID v4 by user-profile-handler (uuid.uuid4()).
const CHILD_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPERATIONS = ['upload', 'download'];
const REPORT_UPLOAD_FAILURE = 'reportUploadFailure';

// iepId as minted by handleUpload below: `iep-${Date.now()}-${base36}`.
const IEP_ID_PATTERN = /^iep-\d{1,16}-[a-z0-9]{1,16}$/;
const UPLOAD_FAILURE_KINDS = new Set(['network', 'http', 'timeout', 'abort']);
// The formats the upload page accepts, by the MIME type it sends. Anything
// else is logged as "other" rather than echoed.
const UPLOAD_FILE_TYPES = new Map([
  ['application/pdf', 'pdf'],
  ['application/msword', 'doc'],
  ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'docx'],
]);
const MAX_HTTP_STATUS = 599;

const RESPONSE_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Cache-Control': 'no-store',
};

const ddbClient = new DynamoDBClient({});
const ddb = DynamoDBDocumentClient.from(ddbClient);
const s3 = new S3Client({ region: process.env.AWS_REGION || 'us-east-1' });

const respond = (statusCode, body) => ({
  statusCode,
  headers: RESPONSE_HEADERS,
  body: JSON.stringify(body),
});

// Every 4xx says why in the log. The reason is what makes "the upload button
// does nothing" diagnosable, so it never carries a filename or a child's id.
const reject = (statusCode, message, reason) => {
  console.warn(`Rejected upload request (${statusCode}): ${reason}`);
  return respond(statusCode, { message });
};

const isPlainObject = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const parseBody = (event) => {
  try {
    const parsed = JSON.parse(event.body);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

// Returns a { status, message, reason } rejection, or null when the request
// is well formed.
const validateRequest = (body) => {
  const missing = ['fileName', 'operation', 'childId'].filter((field) => !body[field]);
  if (missing.length > 0) {
    return {
      status: 400,
      message: 'fileName, operation, and childId are required',
      reason: `missing required field(s) ${missing.join(', ')}`,
    };
  }
  if (typeof body.fileName !== 'string' || typeof body.childId !== 'string' || typeof body.operation !== 'string') {
    return {
      status: 400,
      message: 'fileName, operation, and childId must be strings',
      reason: 'a required field is not a string',
    };
  }
  if (!OPERATIONS.includes(body.operation)) {
    return { status: 400, message: 'operation must be upload or download', reason: 'unsupported operation' };
  }
  if (!CHILD_ID_PATTERN.test(body.childId)) {
    return { status: 400, message: 'childId must be a UUID', reason: 'childId is not a UUID' };
  }
  return null;
};

// Main Lambda entry point
export const handler = async (event) => {
  const userId = event?.requestContext?.authorizer?.jwt?.claims?.sub;
  if (!userId) {
    return reject(401, 'Unauthorized', 'no JWT sub claim on the request');
  }

  const body = parseBody(event);
  if (!body) {
    return reject(400, 'Request body must be a JSON object', 'body is not a JSON object');
  }

  // Its own shape (no fileName), so it is routed before the upload/download
  // validation below.
  if (body.operation === REPORT_UPLOAD_FAILURE) {
    return handleUploadFailureReport(body, userId);
  }

  const invalid = validateRequest(body);
  if (invalid) {
    return reject(invalid.status, invalid.message, invalid.reason);
  }

  if (!BUCKET) {
    console.error('Server misconfigured: BUCKET is not set');
    return respond(500, { error: 'Server configuration error' });
  }

  if (body.operation === 'upload') {
    return handleUpload(body, userId);
  }
  return handleDownload(body, userId);
};

// Reads the caller's own profile and checks that it lists the child. A user
// with no profile, or a profile with no children, owns nothing. A DynamoDB
// error throws to the caller. A strongly consistent read: a parent who has
// just added a child uploads for them seconds later, and an eventually
// consistent read could still miss the child and refuse the upload.
const userOwnsChild = async (userId, childId) => {
  const { Item: profile } = await ddb.send(new GetCommand({
    TableName: USER_PROFILES_TABLE,
    Key: { userId },
    ConsistentRead: true,
  }));
  return Array.isArray(profile?.children)
    && profile.children.some((child) => child?.childId === childId);
};

const handleUpload = async (body, userId) => {
  if (!body.fileType || typeof body.fileType !== 'string') {
    return reject(400, 'fileType is required for upload', 'fileType missing or not a string for upload');
  }

  // The upload fileName becomes the final segment of the S3 key
  // (`{userId}/{childId}/{iepId}/{fileName}`). Path separators or '..'
  // segments stay under the caller's own prefix (no cross-user risk) but
  // mint keys the download branch's ownership guard below can never serve,
  // so reject them up front.
  const nameSegments = body.fileName.split(/[/\\]/);
  if (nameSegments.length > 1 || nameSegments.includes('..')) {
    // The filename itself stays out of the log: it is the parent's own
    // and can carry a child's name. The user id is enough to find the
    // request, and the reason is what makes it diagnosable.
    return reject(400, 'fileName must not contain path separators or ".." segments',
      `fileName contains a path separator or ".." segment (user ${userId})`);
  }

  if (!IEP_DOCUMENTS_TABLE) {
    console.error('Server misconfigured: IEP_DOCUMENTS_TABLE is not set');
    return respond(500, { error: 'Server configuration error' });
  }

  if (!USER_PROFILES_TABLE) {
    console.error('Server misconfigured: USER_PROFILES_TABLE is not set');
    return respond(500, { error: 'Server configuration error' });
  }

  // childId arrives from the client, so it is only trusted once the caller's
  // own profile lists it. A fault reading the profile is a 503, not a 404:
  // it is not a claim that the child belongs to someone else.
  let owned;
  try {
    owned = await userOwnsChild(userId, body.childId);
  } catch (error) {
    console.error('Failed to read user profile:', error?.name ?? 'unknown error');
    return respond(503, { error: 'Service unavailable' });
  }
  if (!owned) {
    return reject(404, 'Child not found', 'childId is not one of the caller\'s children');
  }

  // Generate unique IEP document ID
  const iepId = `iep-${Date.now()}-${Math.random().toString(36).substring(2, 15)}`;
  const s3Key = `${userId}/${body.childId}/${iepId}/${body.fileName}`;

  let signedUrl;
  try {
    signedUrl = await getSignedUrl(s3, new PutObjectCommand({
      Bucket: BUCKET,
      Key: s3Key,
      ContentType: body.fileType,
    }), { expiresIn: URL_EXPIRATION_SECONDS });
  } catch (error) {
    // Presigning signs locally, so a failure here is a server fault, not an AWS outage.
    console.error('Failed to presign upload URL:', error?.name ?? 'unknown error');
    return respond(500, { error: 'Failed to generate signed URL or save document record' });
  }

  // Create document record in DynamoDB. This happens before the browser's
  // presigned PUT below is known to succeed, so status starts at
  // PENDING_UPLOAD rather than PROCESSING: if the PUT never lands (closed
  // tab, dropped network, cancelled request), no S3 event ever fires the
  // orchestrator, and nothing in the pipeline will move this row again.
  // The pending-upload sweep (ddb-service's expire_stale_pending_uploads,
  // scheduled in functions.ts) is what fails it closed instead of leaving
  // it stuck forever.
  const timestamp = Math.floor(Date.now() / 1000);
  const documentRecord = {
    iepId: iepId,
    childId: body.childId,
    userId: userId,
    documentUrl: `s3://${BUCKET}/${s3Key}`,
    createdAt: timestamp,
    updatedAt: timestamp,
    status: 'PENDING_UPLOAD',
    summaries: {}
  };

  // This handler never deletes anything. A parent who replaces their child's
  // IEP keeps the previous one until the new one has finished processing:
  // the pipeline's PurgeReplacedDocuments state (ddb-service
  // purge_replaced_documents) removes the older documents once FinalizeResults
  // has marked this one PROCESSED. Deleting here, at URL-request time, left a
  // family with no IEP whenever the upload was cancelled, the PUT never
  // landed, or the run failed. An abandoned PENDING_UPLOAD row is failed by
  // the pending-upload sweep and takes nothing else with it.

  try {
    await ddb.send(new PutCommand({
      TableName: IEP_DOCUMENTS_TABLE,
      Item: documentRecord
    }));
  } catch (error) {
    console.error('Failed to write IEP document record:', error?.name ?? 'unknown error');
    return respond(503, { error: 'Failed to save document record, please try again' });
  }

  // documentUrl is deliberately NOT returned. It is `s3://{BUCKET}/{key}`,
  // so returning it hands every client the bucket name, and no caller
  // reads it: the browser needs the presigned URL to PUT to and the
  // iepId to poll on, and nothing else.
  //
  // It stays in the DynamoDB row above, where it is load-bearing. Three
  // things parse it as `s3://bucket/key`:
  // ddb-service's _cleanup_unredacted_artifacts (which is what purges the
  // unredacted original), user-profile-handler, and
  // scripts/purge-orphaned-artifacts.py. Dropping the persisted field
  // would leave unredacted uploads behind, so only the response changes.
  return respond(200, { signedUrl, iepId });
};

// Non-upload (download) operations: enforce that the requested S3 key belongs
// to the authenticated user. S3 keys are always laid out as
// `{userId}/{childId}/{iepId}/{filename}` (see the upload branch above), so
// the user prefix is the authoritative ownership boundary. A key outside it
// is answered as not found, the same as a key that does not exist, so the
// response does not reveal whose keys exist.
const handleDownload = async (body, userId) => {
  const expectedPrefix = `${userId}/`;
  const keySegments = body.fileName.split('/');
  if (!body.fileName.startsWith(expectedPrefix) || keySegments.includes('..')) {
    // The key itself stays out of the log: it can carry a filename.
    return reject(404, 'Not found', 'download key is outside the caller\'s prefix or has a ".." segment');
  }

  let signedUrl;
  try {
    signedUrl = await getSignedUrl(s3, new GetObjectCommand({
      Bucket: BUCKET,
      Key: body.fileName,
    }), { expiresIn: URL_EXPIRATION_SECONDS });
  } catch (error) {
    console.error('Failed to presign download URL:', error?.name ?? 'unknown error');
    return respond(500, { error: 'Failed to generate signed URL' });
  }
  return respond(200, { signedUrl });
};

// ── Upload failure reports ─────────────────────────────────────────────
//
// The browser PUTs the file straight to S3 with the presigned URL, so when
// that PUT fails nothing server-side ever hears why: the row sits at
// PENDING_UPLOAD until the sweep fails it, and CloudTrail at most shows the
// CORS preflight. The upload page posts what it saw here instead, and this
// logs it as one UPLOAD_FAILED line.
//
// Every field is coerced to a number, a boolean or a fixed word. Nothing the
// client sends is echoed as text: no filename, no error message.

const asCount = (value) =>
  (Number.isSafeInteger(value) && value >= 0 ? value : 'unknown');

const asHttpStatus = (value) =>
  (Number.isInteger(value) && value >= 0 && value <= MAX_HTTP_STATUS ? value : 'unknown');

const asFlag = (value) => (typeof value === 'boolean' ? value : 'unknown');

const describeUploadFailure = (failure) => {
  const report = isPlainObject(failure) ? failure : {};
  return [
    `kind=${UPLOAD_FAILURE_KINDS.has(report.kind) ? report.kind : 'unknown'}`,
    `status=${asHttpStatus(report.status)}`,
    `elapsedMs=${asCount(report.elapsedMs)}`,
    `bytesSent=${asCount(report.bytesSent)}`,
    `fileSize=${asCount(report.fileSize)}`,
    `fileType=${UPLOAD_FILE_TYPES.get(report.fileType) ?? 'other'}`,
    `fileReadable=${asFlag(report.fileReadable)}`,
    `online=${asFlag(report.online)}`,
  ].join(' ');
};

const handleUploadFailureReport = async (body, userId) => {
  if (typeof body.childId !== 'string' || !CHILD_ID_PATTERN.test(body.childId)) {
    return reject(400, 'childId must be a UUID', 'upload failure report: childId is not a UUID');
  }
  if (typeof body.iepId !== 'string' || !IEP_ID_PATTERN.test(body.iepId)) {
    return reject(400, 'iepId is not valid', 'upload failure report: iepId is malformed');
  }
  if (!IEP_DOCUMENTS_TABLE) {
    console.error('Server misconfigured: IEP_DOCUMENTS_TABLE is not set');
    return respond(500, { error: 'Server configuration error' });
  }

  // Only the document's owner can attach a failure to it, so a caller cannot
  // fill the log with reports against someone else's document.
  let document;
  try {
    ({ Item: document } = await ddb.send(new GetCommand({
      TableName: IEP_DOCUMENTS_TABLE,
      Key: { iepId: body.iepId, childId: body.childId },
    })));
  } catch (error) {
    console.error('Failed to read document for upload failure report:', error?.name ?? 'unknown error');
    return respond(503, { error: 'Service unavailable' });
  }
  if (document?.userId !== userId) {
    return reject(404, 'Document not found', 'upload failure report: iepId is not one of the caller\'s documents');
  }

  // docStatus says whether the file arrived anyway: PENDING_UPLOAD means it
  // did not; anything later means S3 got it and the browser lost the answer.
  console.warn(`UPLOAD_FAILED iep=${body.iepId} docStatus=${document.status ?? 'none'} `
    + describeUploadFailure(body.failure));
  return respond(200, { recorded: true });
};
