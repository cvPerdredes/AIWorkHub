import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

function compileValidator(schema) {
  const ajv = new Ajv2020({ allErrors: true, strict: true, validateFormats: true });
  addFormats(ajv);
  return ajv.compile(schema);
}

export function validateCanonicalSemantics(event) {
  const errors = [];
  if (event.artifactVersion && event.payload && "artifactVersionId" in event.payload) {
    if (event.artifactVersion.artifactVersionId !== event.payload.artifactVersionId) {
      errors.push(
        `artifactVersion.artifactVersionId (${event.artifactVersion.artifactVersionId}) !== payload.artifactVersionId (${event.payload.artifactVersionId})`
      );
    }
  }
  return errors;
}

function applyOperation(document, operation) {
  const path = operation.path.split("/").slice(1).map((p) => p.replaceAll("~1", "/").replaceAll("~0", "~"));
  if (path.length === 0 || path.some((p) => p.length === 0)) {
    throw new Error(`Invalid test JSON Pointer ${operation.path}`);
  }
  let parent = document;
  for (const part of path.slice(0, -1)) {
    if (parent[part] === undefined || parent[part] === null || typeof parent[part] !== "object") {
      throw new Error(`Missing test path parent ${operation.path}`);
    }
    parent = parent[part];
  }
  const key = path.at(-1);
  if (operation.op === "replace" || operation.op === "add") {
    if (operation.op === "replace" && !Object.hasOwn(parent, key)) {
      throw new Error(`Cannot replace missing path ${operation.path}`);
    }
    parent[key] = structuredClone(operation.value);
  } else if (operation.op === "remove") {
    if (!Object.hasOwn(parent, key)) {
      throw new Error(`Cannot remove missing path ${operation.path}`);
    }
    delete parent[key];
  } else {
    throw new Error(`Unsupported test operation ${operation.op}`);
  }
}

async function runSuite(label, schemaRel, vectorsRel, checkSemantic) {
  const schemaPath = fileURLToPath(new URL(schemaRel, import.meta.url));
  const vectorsPath = fileURLToPath(new URL(vectorsRel, import.meta.url));
  const schema = JSON.parse(await readFile(schemaPath, "utf8"));
  const vectors = JSON.parse(await readFile(vectorsPath, "utf8"));
  const validate = compileValidator(schema);

  for (const v of vectors.valid) {
    const schemaOk = validate(v.event);
    const semErrors = checkSemantic ? validateCanonicalSemantics(v.event) : [];
    if (!schemaOk || semErrors.length > 0) {
      throw new Error(`[${label}] Valid vector '${v.name}' failed: ${JSON.stringify(validate.errors)} ${semErrors.join("; ")}`);
    }
  }

  const byName = new Map(vectors.valid.map((v) => [v.name, v.event]));
  for (const v of vectors.invalid) {
    const base = byName.get(v.basedOn);
    if (!base) throw new Error(`[${label}] Missing base '${v.basedOn}'`);
    const evt = structuredClone(base);
    for (const op of v.operations) applyOperation(evt, op);
    const schemaOk = validate(evt);
    const semErrors = checkSemantic ? validateCanonicalSemantics(evt) : [];
    if (schemaOk && semErrors.length === 0) {
      throw new Error(`[${label}] Invalid vector '${v.name}' was unexpectedly accepted`);
    }
  }

  console.log(`PASS [${label}]: valid=${vectors.valid.length}/${vectors.valid.length}, invalid=${vectors.invalid.length}/${vectors.invalid.length}`);
}

if (process.argv[1] && pathResolveEqual(process.argv[1], fileURLToPath(import.meta.url))) {
  await runSuite("v0.2-candidate (Astra baseline)", "../schemas/trace-v0.2-candidate.schema.json", "./trace-v0.2-test-vectors.json", false);
  await runSuite("v0.2.1-revised (R1-R6)", "../schemas/trace-v0.2.1-revised.schema.json", "./trace-v0.2.1-test-vectors.json", true);
}

function pathResolveEqual(a, b) {
  return a.toLowerCase() === b.toLowerCase();
}
