"""Extract DOCX body text from stdin without saving or unpacking the document."""

import io
import json
import sys
import zipfile
from xml.parsers import expat


MAX_INPUT = 2 * 1024 * 1024
MAX_XML = 4 * 1024 * 1024
MAX_EXPANDED = 16 * 1024 * 1024
WORD_NAMESPACES = {
    "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
    "http://purl.oclc.org/ooxml/wordprocessingml/main",
}


def extract_docx(data):
    if len(data) > MAX_INPUT:
        raise ValueError("讲稿文件不能超过 2 MB")
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            entries = archive.infolist()
            if len(entries) > 1000 or sum(item.file_size for item in entries) > MAX_EXPANDED:
                raise ValueError("DOCX 解压后内容过大，请另存为 TXT 或缩短正文后重新导入")
            documents = [item for item in entries if item.filename == "word/document.xml"]
            if len(documents) != 1:
                raise ValueError("文件不是有效的 DOCX 文档，未找到唯一正文")
            document = documents[0]
            if document.flag_bits & 1:
                raise ValueError("暂不支持加密的 DOCX，请解除密码后重新选择")
            if document.file_size > MAX_XML:
                raise ValueError("DOCX 正文过大，请另存为 TXT 或缩短正文后重新导入")
            xml = archive.read(document)
    except (zipfile.BadZipFile, RuntimeError, NotImplementedError) as error:
        raise ValueError("无法读取 DOCX，请确认文件未损坏、未加密且不是旧版 DOC") from error

    # Expat rejects DTDs before any entity expansion. It never opens document links.
    parser = expat.ParserCreate(namespace_separator="}")
    paragraphs = []
    paragraph = None
    body_depth = None
    text_depth = None
    skipped_depth = None
    depth = 0
    root_seen = False
    units = 0

    def word_name(name):
        namespace, _, local = name.rpartition("}")
        return local if namespace in WORD_NAMESPACES else None

    def append(text):
        nonlocal units
        if paragraph is None:
            return
        units += len(text.encode("utf-16-le")) // 2
        if units > 15000:
            raise ValueError("讲稿不能超过 15000 个字符，请只导入需要练习的部分")
        paragraph.append(text)

    def start(name, attributes):
        nonlocal depth, root_seen, body_depth, text_depth, skipped_depth, paragraph
        depth += 1
        local = word_name(name)
        if not root_seen:
            root_seen = True
            if local != "document":
                raise ValueError("DOCX 正文格式无效")
        if skipped_depth is not None:
            return
        if local == "body":
            body_depth = depth
        elif body_depth is not None:
            # Use the final text view: deleted revisions and drawing text are excluded.
            if local in {"del", "moveFrom", "drawing", "pict"}:
                skipped_depth = depth
            elif local == "p":
                paragraph = []
            elif local == "t":
                text_depth = depth
            elif local == "tab":
                append("\t")
            elif local in {"br", "cr"}:
                append("\n")

    def end(name):
        nonlocal depth, body_depth, text_depth, skipped_depth, paragraph, units
        local = word_name(name)
        if skipped_depth is not None:
            if depth == skipped_depth:
                skipped_depth = None
        elif local == "p" and paragraph is not None:
            paragraphs.append("".join(paragraph))
            units += 1
            paragraph = None
        elif depth == text_depth:
            text_depth = None
        if depth == body_depth:
            body_depth = None
        depth -= 1

    def characters(text):
        if text_depth is not None and skipped_depth is None:
            append(text)

    def reject_doctype(*_args):
        raise ValueError("DOCX 正文包含不支持的 XML 文档类型声明")

    parser.StartElementHandler = start
    parser.EndElementHandler = end
    parser.CharacterDataHandler = characters
    parser.StartDoctypeDeclHandler = reject_doctype
    try:
        parser.Parse(xml, True)
    except expat.ExpatError as error:
        raise ValueError("DOCX 正文 XML 已损坏，请重新保存文档") from error
    text = "\n".join(paragraphs)
    if len(text.encode("utf-16-le")) // 2 > 15000:
        raise ValueError("讲稿不能超过 15000 个字符，请只导入需要练习的部分")
    if not text.strip():
        raise ValueError("DOCX 没有可导入的正文文字；图片或扫描内容暂不支持，请改用含文字的 TXT 或 DOCX")
    return text


if __name__ == "__main__":
    try:
        result = {"text": extract_docx(sys.stdin.buffer.read(MAX_INPUT + 1))}
    except (ValueError, OSError, EOFError) as error:
        result = {"error": str(error)}
    sys.stdout.write(json.dumps(result, ensure_ascii=False))
