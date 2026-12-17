# Third-Party Notices

`@tach-tax/redact` is licensed under the Apache License, Version 2.0 (see `LICENSE` and `NOTICE`). It depends on the following permissively licensed third-party runtime packages and optional local models:

## Direct Runtime Dependencies & Optional Peer Dependencies

| Component | Version | License | Upstream |
| --- | --- | --- | --- |
| `pdfjs-dist` (Mozilla PDF.js) | 6.3.289 | Apache-2.0 | https://github.com/mozilla/pdf.js |
| `@pdf-lib/upng` | 1.0.1 | MIT | https://github.com/Hopding/upng |
| `pdf-lib` | 1.17.1 | MIT | https://github.com/Hopding/pdf-lib |
| `onnxruntime-web` | 1.31.1 | MIT | https://github.com/microsoft/onnxruntime |
| `tesseract.js-core` (Tesseract OCR WASM) | 7.0.0 | Apache-2.0 | https://github.com/naptha/tesseract.js-core |
| `@napi-rs/canvas` (optional CLI peer) | 1.2.1 | MIT | https://github.com/Brooooooklyn/canvas |
| `onnxruntime-node` (optional CLI peer) | 1.31.1 | MIT | https://github.com/microsoft/onnxruntime |

## Transitive Runtime Dependencies (from `package-lock.json`)

| Component | Version | License |
| --- | --- | --- |
| `@pdf-lib/standard-fonts` | 1.0.0 | MIT |
| `@protobufjs/aspromise` | 1.1.2 | BSD-3-Clause |
| `@protobufjs/base64` | 1.1.2 | BSD-3-Clause |
| `@protobufjs/codegen` | 2.0.5 | BSD-3-Clause |
| `@protobufjs/eventemitter` | 1.1.1 | BSD-3-Clause |
| `@protobufjs/fetch` | 1.1.1 | BSD-3-Clause |
| `@protobufjs/float` | 1.0.2 | BSD-3-Clause |
| `@protobufjs/path` | 1.1.2 | BSD-3-Clause |
| `@protobufjs/pool` | 1.1.0 | BSD-3-Clause |
| `@protobufjs/utf8` | 1.1.2 | BSD-3-Clause |
| `@types/node` (type defs via `protobufjs`) | 22.20.4 | MIT |
| `flatbuffers` | 25.9.23 | Apache-2.0 |
| `guid-typescript` | 1.0.9 | ISC |
| `long` | 5.3.2 | Apache-2.0 |
| `onnxruntime-common` | 1.31.1 | MIT |
| `pako` | 1.0.11 | (MIT AND Zlib) |
| `platform` | 1.3.6 | MIT |
| `protobufjs` | 7.6.6 | BSD-3-Clause |
| `tslib` | 1.14.1 | 0BSD |
| `undici-types` (type defs via `@types/node`) | 6.21.0 | MIT |

## Optional Locally Downloaded Models & Language Data (Not Bundled in npm Package)

| Asset | License | SHA-256 & Source |
| --- | --- | --- |
| `PaddlePaddle/PP-OCRv6_small_det_onnx` (`inference.onnx`) | Apache-2.0 | `d73e0058b7a8086bbd57f3d10b8bcd4ff95363f67e06e2762b5e814fe9c9410e` — https://huggingface.co/PaddlePaddle/PP-OCRv6_small_det_onnx |
| `PaddlePaddle/PP-OCRv6_small_det_onnx` (`inference.yml`) | Apache-2.0 | `193f435274bf9f0b5f71a929bbfbcf148282df7e633b34e7c373e8f44741b516` — https://huggingface.co/PaddlePaddle/PP-OCRv6_small_det_onnx |
| `PaddlePaddle/PP-OCRv6_small_rec_onnx` (`inference.onnx`) | Apache-2.0 | `5435fd747c9e0efe15a96d0b378d5bd157e9492ed8fd80edf08f30d02fa24634` — https://huggingface.co/PaddlePaddle/PP-OCRv6_small_rec_onnx |
| `PaddlePaddle/PP-OCRv6_small_rec_onnx` (`inference.yml`) | Apache-2.0 | `ab078671bb49f06228eadccd34f1bb501e157f7a047095ffb943ba81512c77d1` — https://huggingface.co/PaddlePaddle/PP-OCRv6_small_rec_onnx |
| `PaddlePaddle/PP-OCRv6_tiny_det_onnx` (`inference.onnx`) | Apache-2.0 | `193bab7a04fca699a6c82e6abb5b81bdb28177f0abd4062552b04908dafb19f8` — https://huggingface.co/PaddlePaddle/PP-OCRv6_tiny_det_onnx |
| `PaddlePaddle/PP-OCRv6_tiny_det_onnx` (`inference.yml`) | Apache-2.0 | `3ac018be6f97499a08faa3bbdeb33640968d9307f6736d152902747a9f259593` — https://huggingface.co/PaddlePaddle/PP-OCRv6_tiny_det_onnx |
| `PaddlePaddle/PP-OCRv6_tiny_rec_onnx` (`inference.onnx`) | Apache-2.0 | `9ef676d6ed3c88256a2d92c640c44f25b0c40947e111b14b8be8f594091563e6` — https://huggingface.co/PaddlePaddle/PP-OCRv6_tiny_rec_onnx |
| `PaddlePaddle/PP-OCRv6_tiny_rec_onnx` (`inference.yml`) | Apache-2.0 | `66170210bad538e83fff3c4a3867e547d6bf20b50d64b20347c4b913f3034ea1` — https://huggingface.co/PaddlePaddle/PP-OCRv6_tiny_rec_onnx |
| `tessdata_fast` v4.1.0 (`eng.traineddata`) | Apache-2.0 | `7d4322bd2a7749724879683fc3912cb542f19906c83bcc1a52132556427170b2` — https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/4.1.0/eng.traineddata |
| `Mozilla/smart-pii-redactor-v1-onnx` (`onnx/model_q4.onnx`) | Apache-2.0 (base model MIT) | `d4d7a4f984bd57032bc9a8d4c642879d5b460b995a317082f22d6e5d964c0357` — https://huggingface.co/Mozilla/smart-pii-redactor-v1-onnx |
| `Mozilla/smart-pii-redactor-v1-onnx` (`tokenizer.json`) | Apache-2.0 (base model MIT) | `34db0a1703b637fb1be0fd0a16496d73a0ef728fb37f35bbcfa4936a8f331fe1` — https://huggingface.co/Mozilla/smart-pii-redactor-v1-onnx |

---

## License Texts

### Apache License 2.0 (PaddlePaddle PP-OCRv6 Tiny and Small models and configurations, `pdfjs-dist`, `tesseract.js-core`, `flatbuffers`, `long`, `tessdata_fast`, `Mozilla/smart-pii-redactor-v1-onnx`)

Licensed under the Apache License, Version 2.0 (the "License"); you may not use these components except in compliance with the License. The full canonical Apache License 2.0 text is distributed in `LICENSE` and at https://www.apache.org/licenses/LICENSE-2.0. Unless required by applicable law or agreed to in writing, software distributed under the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.

### MIT License (`pdf-lib`, `@pdf-lib/standard-fonts`, `@pdf-lib/upng`, `onnxruntime-web`, `onnxruntime-node`, `onnxruntime-common`, `@napi-rs/canvas`, `pako`, `platform`)

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

### BSD 3-Clause License (`protobufjs`, `@protobufjs/*`)

Copyright (c) 2016, Daniel Wirtz. All rights reserved.

Redistribution and use in source and binary forms, with or without modification, are permitted provided that the following conditions are met:

* Redistributions of source code must retain the above copyright notice, this list of conditions and the following disclaimer.
* Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following disclaimer in the documentation and/or other materials provided with the distribution.
* Neither the name of its author, nor the names of its contributors may be used to endorse or promote products derived from this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.

### Zlib License (`pako`)

This software is provided 'as-is', without any express or implied warranty. In no event will the authors be held liable for any damages arising from the use of this software. Permission is granted to anyone to use this software for any purpose, including commercial applications, and to alter it and redistribute it freely, subject to the following restrictions: (1) The origin of this software must not be misrepresented; you must not claim that you wrote the original software; (2) Altered source versions must be plainly marked as such, and must not be misrepresented as being the original software; (3) This notice may not be removed or altered from any source distribution.

### ISC License (`guid-typescript`)

Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby granted, provided that the above copyright notice and this permission notice appear in all copies. THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.

### 0BSD License (`tslib`)

Copyright (c) Microsoft Corporation.

Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby granted.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
