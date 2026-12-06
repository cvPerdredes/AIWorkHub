import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEMAS_DIR = path.resolve(__dirname, "../schemas");

function loadSchema(filename) {
  return JSON.parse(readFileSync(path.join(SCHEMAS_DIR, filename), "utf8"));
}

const ajv = new Ajv2020({ allErrors: true, strict: true, validateFormats: true });
addFormats(ajv);

const validateExternalIngestSchema = ajv.compile(loadSchema("trace-v0.2.1-ingest-external.schema.json"));
const validateHumanIngestSchema = ajv.compile(loadSchema("trace-v0.2.1-ingest-human.schema.json"));
const validateCanonicalSchema = ajv.compile(loadSchema("trace-v0.2.1-revised.schema.json"));

export function validateExternalIngest(body) {
  const ok = validateExternalIngestSchema(body);
  if (!ok) {
    return { ok: false, errors: validateExternalIngestSchema.errors ?? [] };
  }
  return { ok: true, errors: [] };
}

export function validateHumanIngest(body) {
  const ok = validateHumanIngestSchema(body);
  if (!ok) {
    return { ok: false, errors: validateHumanIngestSchema.errors ?? [] };
  }
  return { ok: true, errors: [] };
}

export function validateCanonicalTrace(event) {
  const ok = validateCanonicalSchema(event);
  if (!ok) {
    return { ok: false, errors: validateCanonicalSchema.errors ?? [] };
  }
  if (event.artifactVersion && event.payload && "artifactVersionId" in event.payload) {
    if (event.artifactVersion.artifactVersionId !== event.payload.artifactVersionId) {
      return {
        ok: false,
        errors: [
          {
            message: `artifactVersion.artifactVersionId (${event.artifactVersion.artifactVersionId}) must match payload.artifactVersionId (${event.payload.artifactVersionId})`,
          },
        ],
      };
    }
  }
  return { ok: true, errors: [] };
}

export function sortJsonValue(value) {
  if (Array.isArray(value)) {
    return value.map(sortJsonValue);
  }
  if (value !== null && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) {
        out[key] = sortJsonValue(value[key]);
      }
    }
    return out;
  }
  return value;
}

export function canonicalStringify(value) {
  return JSON.stringify(sortJsonValue(value));
}

export function sha256Hex(input) {
  return createHash("sha256").update(input).digest("hex");
}
