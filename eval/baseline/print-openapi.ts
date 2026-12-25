import { openApiDocument } from "../../src/company-api/openapi.ts";

console.log(JSON.stringify(openApiDocument("http://company.example")));
