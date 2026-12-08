# Third-Party Notices

`@tach-tax/redact` is licensed under the Apache License, Version 2.0 (see `LICENSE`). It incorporates or depends on the following permissively licensed third-party software and optional models:

| Component | License | Copyright / Upstream |
| --- | --- | --- |
| `pdfjs-dist` (Mozilla PDF.js) | Apache-2.0 | Mozilla and individual contributors — https://github.com/mozilla/pdf.js |
| `pdf-lib` | MIT | Andrew Dillon — https://github.com/Hopding/pdf-lib |
| `onnxruntime-web` / `onnxruntime-node` | MIT | Microsoft Corporation — https://github.com/microsoft/onnxruntime |
| `tesseract.js-core` (Tesseract OCR WASM) | Apache-2.0 | Tesseract OCR authors & naptha — https://github.com/naptha/tesseract.js-core |
| `tessdata_fast` v4.1.0 (`eng.traineddata`, SHA-256 `7d4322bd2a7749724879683fc3912cb542f19906c83bcc1a52132556427170b2`) | Apache-2.0 | Google / Tesseract OCR — https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/4.1.0/eng.traineddata |
| `Mozilla/smart-pii-redactor-v1-onnx` (`onnx/model_q4.onnx` SHA-256 `d4d7a4f984bd57032bc9a8d4c642879d5b460b995a317082f22d6e5d964c0357`, `tokenizer.json` SHA-256 `34db0a1703b637fb1be0fd0a16496d73a0ef728fb37f35bbcfa4936a8f331fe1`) | Apache-2.0 (base model MIT) | Mozilla — https://huggingface.co/Mozilla/smart-pii-redactor-v1-onnx |
| `@napi-rs/canvas` (optional CLI peer) | MIT | Brooooooklyn — https://github.com/Brooooooklyn/canvas |
| Transitive runtime packages (`protobufjs`, `@protobufjs/*`, `webidl-conversions`, `pako`, `tslib`) | Apache-2.0, MIT, BSD-2-Clause, BSD-3-Clause, ISC, 0BSD, Zlib | Respective authors (see `package-lock.json`) |

## MIT License Notice (pdf-lib, onnxruntime, @napi-rs/canvas, pako)

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

## Apache License 2.0 Notice (pdfjs-dist, tesseract.js-core, tessdata_fast, Mozilla/smart-pii-redactor-v1-onnx)

Licensed under the Apache License, Version 2.0 (the "License"); you may not use these components except in compliance with the License. You may obtain a copy of the License in `LICENSE` or at http://www.apache.org/licenses/LICENSE-2.0. Unless required by applicable law or agreed to in writing, software distributed under the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.

## BSD 3-Clause Notice (protobufjs)

Redistribution and use in source and binary forms, with or without modification, are permitted provided that the following conditions are met: (1) Redistributions of source code must retain the copyright notice, this list of conditions and the following disclaimer; (2) Redistributions in binary form must reproduce the copyright notice, this list of conditions and the following disclaimer in the documentation and/or other materials provided with the distribution; (3) Neither the name of the copyright holder nor the names of its contributors may be used to endorse or promote products derived from this software without specific prior written permission.
