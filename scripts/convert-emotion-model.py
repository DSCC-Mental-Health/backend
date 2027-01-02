"""Turns the model saved by the training notebook into models/steady-emotion.

    pip install torch transformers onnx onnxruntime onnx_ir
    python scripts/convert-emotion-model.py path/to/steady-emotion

The input is the unzipped steady-emotion folder (section 10 of the notebook).
Weights are stored in 8 bits, which takes the file from 329 MB to 88 MB: under
GitHub's 100 MB limit, and small enough in memory for a 512 MB server. Only the
weights are rounded. Rounding the activations too (quantize_dynamic on
everything) is faster but changed the answer on 1 in 28 test comments.

Afterwards change MODEL_NAME in src/services/localEmotionModel.js and run
npm test.
"""
import shutil
import sys
import tempfile
from pathlib import Path

import numpy as np
import onnx
import onnxruntime as ort
import torch
from onnxruntime.quantization import QuantType, quantize_dynamic
from onnxruntime.quantization.matmul_nbits_quantizer import MatMulNBitsQuantizer
from transformers import AutoModelForSequenceClassification, AutoTokenizer

source = Path(sys.argv[1])
target = Path(__file__).resolve().parent.parent / "models" / "steady-emotion"
target.mkdir(parents=True, exist_ok=True)

tokenizer = AutoTokenizer.from_pretrained(source)
model = AutoModelForSequenceClassification.from_pretrained(source).eval()
sample = tokenizer(["Booked out today, so happy to see my family"], return_tensors="pt")
names = ["input_ids", "attention_mask"]

with tempfile.TemporaryDirectory() as tmp:
    full, small = f"{tmp}/full.onnx", f"{tmp}/small.onnx"
    torch.onnx.export(
        model, tuple(sample[n] for n in names), full, input_names=names, output_names=["logits"],
        opset_version=17, dynamo=False,
        dynamic_axes={**{n: {0: "batch", 1: "seq"} for n in names}, "logits": {0: "batch"}})
    quantize_dynamic(full, small, weight_type=QuantType.QInt8, op_types_to_quantize=["Gather"])
    quantizer = MatMulNBitsQuantizer(onnx.load(small), bits=8, block_size=32, is_symmetric=True, accuracy_level=4)
    quantizer.process()
    quantizer.model.save_model_to_file(str(target / "model.onnx"))

for name in ("config.json", "tokenizer.json", "tokenizer_config.json"):
    shutil.copy(source / name, target / name)

session = ort.InferenceSession(str(target / "model.onnx"))
converted = session.run(None, {n: sample[n].numpy() for n in names})[0]
with torch.no_grad():
    original = model(**{n: sample[n] for n in names}).logits.numpy()
print("largest difference from the original (logits):", float(np.abs(converted - original).max()))
