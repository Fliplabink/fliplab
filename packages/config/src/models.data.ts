import type { ModelConfig } from "./models.js";
/** Demo models: miner/miner-node/tools/build_reference_models.py. Others: miner/gpu-test/check_answers.py. Never add an entry without a computed hash. */
export const models: ModelConfig[] = [
  {"modelId": "infer-ref-a", "modelHash": "0x3e8e8ce4d17cb46fee9ba2d9c7005c31f91d06f7b83db476126f49871648858f", "parameters": 721792, "contextLength": 4096, "toolCalls": false, "tolerance": {"maxExpMismatches": 39, "maxMantissaMean": 2.07, "maxMantissaMedian": 1.5}, "demo": true, "sourceUrl": null},
  {"modelId": "infer-ref-b", "modelHash": "0x5395da3311880ec596f4d57e194975c4e4f49025134806b8dc0732f0cb041f75", "parameters": 328064, "contextLength": 4096, "toolCalls": false, "tolerance": {"maxExpMismatches": 40, "maxMantissaMean": 2.06, "maxMantissaMedian": 1.5}, "demo": true, "sourceUrl": null},
  {"modelId": "Qwen2.5-0.5B-Instruct", "modelHash": "0xe702c869285f94912fd8f9bcd717750649f6876070dbaadfbe4e22181852696f", "parameters": 494032768, "contextLength": 32768, "toolCalls": false, "tolerance": {"maxExpMismatches": 20, "maxMantissaMean": 6.17, "maxMantissaMedian": 4.0}, "demo": false, "sourceUrl": "https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct"},
  {"modelId": "Qwen2.5-1.5B-Instruct", "modelHash": "0x189e735b7f9eb2dcdd2b4bbf3958003c9a9e45227dc634f22a1613f8bdc1c514", "parameters": 1543714304, "contextLength": 32768, "toolCalls": false, "tolerance": {"maxExpMismatches": 16, "maxMantissaMean": 3.59, "maxMantissaMedian": 4.0}, "demo": false, "sourceUrl": "https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct"},
];
