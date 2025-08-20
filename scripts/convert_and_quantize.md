# YOLOv5 ONNX Export & Quantization Guide

This guide shows how to export `yolov5n` (nano) to ONNX (320x320) and optionally quantize it for better WASM / CPU performance.

## 1. Environment Setup
```bash
python -m venv .venv
source .venv/bin/activate   # Windows: .venv\Scripts\activate
pip install --upgrade pip
```

## 2. Get YOLOv5 Code & Requirements
```bash
git clone https://github.com/ultralytics/yolov5.git
cd yolov5
pip install -r requirements.txt  # installs torch, torchvision, etc.
```
(Alternative) Skip clone and use pip:
```bash
pip install yolov5  # provides CLI but cloning keeps export script explicit
```

## 3. Download Weights
By default repo has scripts to auto-download weights. For nano:
```bash
python path/to/yolov5/export.py --weights yolov5n.pt --include onnx --img 320 320 --simplify
```
Output: `yolov5n.onnx` (fixed 320x320 input).

### Notes on Export Options
- `--img 320 320` fixes spatial size (recommended for fastest inference in browser & simpler tensor handling).
- Dynamic shapes: add `--dynamic` (creates dynamic axes for (batch,height,width)). Dynamic ONNX is more flexible but slightly slower & harder to optimize.
- `--simplify` runs onnx-simplifier pass to remove redundant ops.

## 4. Place Model for Frontend
Copy resulting ONNX:
```bash
mkdir -p frontend/public/models
cp yolov5n.onnx frontend/public/models/yolov5n.onnx
```
Then update code to load `/models/yolov5n.onnx`.

## 5. (Optional) Dynamic Quantization
Dynamic quantization reduces weight precision to INT8; activations stay FP (fast & safe). Good starting point.
```bash
pip install onnxruntime onnxruntime-tools
python -m onnxruntime_tools.transformers.quantize_dynamic \
  --input yolov5n.onnx \
  --output yolov5n.dynamic.quant.onnx \
  --optimize_model
```
Result file often smaller & faster on CPU / WASM. Verify accuracy drop is acceptable.

## 6. (Optional) Static (PTQ) Quantization
Requires calibration dataset (few hundred representative images):
```python
from onnxruntime.quantization import CalibrationDataReader, QuantFormat, quantize_static
from onnxruntime.quantization import QuantType

# Implement a simple data reader
class YoloCalibReader(CalibrationDataReader):
    def __init__(self, image_paths):
        self.image_paths = iter(image_paths)
    def get_next(self):
        try:
            path = next(self.image_paths)
        except StopIteration:
            return None
        # Preprocess to NCHW float32 -> return dict with original input name
        # (Implement same resize + normalize as runtime) TODO user-specific
        return { 'images': preprocessed_numpy }

image_list = [...]  # paths
quantize_static(
    model_input='yolov5n.onnx',
    model_output='yolov5n.static.int8.onnx',
    calibration_data_reader=YoloCalibReader(image_list),
    weight_type=QuantType.QInt8, quant_format=QuantFormat.QOperator
)
```
Check that all required ops have quant kernels in target runtime.

## 7. Validate Model
Run quick shape & inference sanity test:
```python
import onnx, onnxruntime as ort, numpy as np
onnx.checker.check_model('yolov5n.onnx')
sess = ort.InferenceSession('yolov5n.onnx', providers=['CPUExecutionProvider'])
import cv2
img = cv2.imread('sample.jpg')
img = cv2.resize(img, (320,320))[:, :, ::-1]
arr = img.astype('float32')/255.0
arr = arr.transpose(2,0,1)[None]
out = sess.run(None, { 'images': arr })
print([o.shape for o in out])
```

## 8. Performance Considerations
- Fixed-size (320x320) avoids internal reallocation & simplifies pre/post code.
- Smaller models (nano) + quantization yield faster WASM + lower bandwidth if you later send tensors.
- WebGPU EP (when available in onnxruntime-web) may ignore some INT8 paths; compare both quantized & FP.

## 9. Download Prebuilt (Optional)
If you prefer to skip export, download a preconverted nano ONNX (ensure license compliance) and place as:
```
frontend/public/models/yolov5n.onnx
```
(Example placeholder URL: https://example.com/models/yolov5n.onnx)

## 10. Cleanup
Optional removal of temporary clone:
```bash
rm -rf yolov5
```

## 11. Script Version
See `convert_yolov5_to_onnx.sh` for automated steps.
