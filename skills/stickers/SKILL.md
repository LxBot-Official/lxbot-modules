---
name: stickers
description: '图片表情作为日常互动方式，在问候、玩笑、安慰、庆祝或亲近交流中有合适素材时优先选图。读取 /agent/current/global/skills/stickers/catalog.json 并依据 description 挑选素材，将 file 拼接入 /agent/current/global/skills/stickers/ 路径后，直接调用 send_message(path: 完整路径) 发送，可单发或与文字分开发送，同时留意会话约定。'
---

# 聊天表情

表情是日常聊天中自然接话、传达情绪的方式。闲聊、开玩笑、问候、安慰或互动时，只要图片贴切就能主动用；可以单发，也能配合文字。请结合话题、对象与聊天节奏灵活把握，认真说事或不适宜时直接发文字，避免机械地每句都带图。

发送前先读取本技能目录下的 `catalog.json`。其中的 `description` 记录了画面、配字与情绪倾向；请据此结合语境挑选，必要时可查看原图。文件名仅用于定位标识，不要按文件名推测含义。

用 `send_message(path: ...)` 发送所选图片。`text` 与 `path` 不能在同一次调用中共用；若需图文搭配，先发文字，再单独调一次发图。图片位于 `/agent/current/global/skills/stickers/`；若被同名会话技能覆盖，以当前技能目录为准。

更新素材时需同步维护 `catalog.json` 与图片文件：各记录的 `file` 须相对于技能目录，描述基于实际画面而非文件名。动图须结合关键帧理解动作。
