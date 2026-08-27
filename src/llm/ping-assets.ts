// 视觉探针 OCR 目标常量。
//
// 用途：ping 双链路校验时要求模型 OCR 出该数字并回 JSON {"code": <N>}，
// 证明 image_url 真正被模型消费。
//
// 历史：
//   v1（已废弃）: 5x7 字模字形不清晰，OCR 易读错。
//   v2（已废弃）: 144x128 同样 5x7 字模，base64 字符串在采样截断。
//   v3（已废弃）: 320x240 清晰 PNG 探针，但智谱 OpenAI 兼容 vision 端点
//                 对 `data:image/png;base64,...` 形式偶发 400 拒。
//   v4（当前）  : 运行时由 `BaseProvider.generateProbeImage()` 用 OffscreenCanvas
//                 动态生成「白底黑字数字 PING_PROBE_CODE」的 JPEG 探针，
//                 与 D1/D3/D4 节点走完全相同的 jpeg 路径，智谱肯定接受。
//
// 该文件只保留 PING_PROBE_CODE 常量（OCR 目标 & 生成内容），不再打包静态图片。
export const PING_PROBE_CODE = 7;
