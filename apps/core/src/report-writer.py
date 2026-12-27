"""Render Q-Kuber's server-built publication model to stdout. No network or external assets."""
import base64
import io
import json
import os
import re
import sys
from html import escape
from pathlib import Path


def png_image(encoded):
    from PIL import Image
    image = Image.open(io.BytesIO(base64.b64decode(encoded, validate=True)), formats=["PNG"])
    if max(image.size) > 2048:
        raise ValueError("Logo exceeds image size limit")
    image.thumbnail((600, 220))
    out = io.BytesIO()
    image.convert("RGBA").save(out, format="PNG")
    return out.getvalue(), image.size


def markdown_text(value):
    return re.sub(r"([\\\[\]()|*_#~!\x60>])", r"\\\1", escape(value.replace("\n", " "), quote=False))


def markdown(r, b, logo):
    # CommonMark has no font or colour controls. Preserve those choices for downstream writers.
    theme = {key: value for key, value in b.items() if key != "logoPng"}
    lines = ["---", "report_brand: " + json.dumps(theme, ensure_ascii=False), "---", ""]
    if logo:
        lines += ["![Organisation logo](data:image/png;base64," + base64.b64encode(logo[0]).decode() + ")", ""]
    lines += [markdown_text(r["organisation"]), "", "# " + markdown_text(r["title"]), "", markdown_text(r["subtitle"]), ""]
    lines += [markdown_text(n) + "\n" for n in r["notes"]]
    for s in r["sections"]:
        lines += ["## " + markdown_text(s["title"]), ""]
        lines += [markdown_text(n) + "\n" for n in s["notes"]]
        if s["columns"]:
            for row in [s["columns"], ["---"] * len(s["columns"]), *s["rows"]]:
                lines.append("| " + " | ".join(markdown_text(x) for x in row) + " |")
        lines.append("")
    return ("\n".join(lines) + markdown_text(b["footer"]) + "\n").encode()


def html(r, b, logo):
    a, h, rule = b["accents"]
    space = {"classic": 8, "modern": 11, "compact": 4}[b["style"]]
    css = f"""@page{{size:A4;margin:18mm}}*{{box-sizing:border-box}}body{{margin:auto;max-width:58rem;padding:2rem;
    color:#17242b;font:15px/1.5 '{b['bodyFont']}',sans-serif}}header{{border-top:6px solid {a}}}
    h1,h2{{font-family:'{b['headingFont']}',serif;line-height:1.2}}h2{{border-left:5px solid {h};padding-left:.5em}}
    img{{max-width:140px;max-height:60px;margin-top:1rem}}table{{width:100%;border-collapse:collapse;overflow-wrap:anywhere}}
    th,td{{text-align:left;vertical-align:top;padding:{space}px;border-bottom:1px solid #cbd2d5}}th{{background:#edf1f2;border-top:2px solid {rule}}}
    tr{{break-inside:avoid}}thead{{display:table-header-group}}h2{{break-after:avoid}}footer{{border-top:2px solid {rule};margin-top:2rem}}"""
    page = ['<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">',
            "<title>" + escape(r["title"]) + "</title><style>" + css + "</style><body><header>"]
    if logo:
        page.append('<img alt="Organisation logo" src="data:image/png;base64,' + base64.b64encode(logo[0]).decode() + '">')
    page.extend("<" + t + ">" + escape(v) + "</" + t + ">" for t, v in
                [("p", r["organisation"]), ("h1", r["title"]), ("p", r["subtitle"])])
    page.append("</header>")
    page.extend("<p>" + escape(n) + "</p>" for n in r["notes"])
    for s in r["sections"]:
        page.append("<section><h2>" + escape(s["title"]) + "</h2>")
        page.extend("<p>" + escape(n) + "</p>" for n in s["notes"])
        if s["columns"]:
            page.append("<table><thead><tr>" + "".join('<th scope="col">' + escape(x) + "</th>" for x in s["columns"]) + "</tr></thead><tbody>")
            for row in s["rows"]:
                page.append("<tr>" + "".join("<td>" + escape(x) + "</td>" for x in row) + "</tr>")
            page.append("</tbody></table>")
        page.append("</section>")
    return ("".join(page) + "<footer>" + escape(b["footer"]) + "</footer></body></html>").encode()


def docx(r, b, logo):
    from docx import Document
    from docx.shared import Inches, Pt, RGBColor
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    d = Document()
    d.core_properties.title = r["title"]
    d.core_properties.author = r["organisation"]
    normal = d.styles["Normal"]
    normal.font.name = b["bodyFont"]
    normal.font.size = Pt(9 if b["style"] == "compact" else 10)
    normal.paragraph_format.space_after = Pt({"compact": 2, "classic": 5, "modern": 8}[b["style"]])
    for name, accent in zip(["Title", "Heading 1", "Subtitle"], b["accents"]):
        style = d.styles[name]
        style.font.name = b["headingFont"]
        fonts = style.element.get_or_add_rPr().rFonts
        for attr in ("asciiTheme", "hAnsiTheme"):
            fonts.attrib.pop(qn("w:" + attr), None)
        style.font.color.rgb = RGBColor.from_string(accent[1:])
    header = d.sections[0].header.paragraphs[0]
    if logo:
        width, height = logo[1]
        header.add_run().add_picture(io.BytesIO(logo[0]), width=Inches(min(1.45, .55 * width / height)))
        header.add_run("   ")
    header.add_run(r["organisation"])
    d.add_heading(r["title"], 0)
    d.add_paragraph(r["subtitle"], "Subtitle")
    for n in r["notes"]:
        d.add_paragraph(n)
    for s in r["sections"]:
        d.add_heading(s["title"], 1)
        for n in s["notes"]:
            d.add_paragraph(n)
        if s["columns"]:
            table = d.add_table(rows=0, cols=len(s["columns"]))
            table.style = "Light Shading Accent 1"
            for i, row in enumerate([s["columns"], *s["rows"]]):
                tr = table.add_row()
                if i == 0:
                    tr._tr.get_or_add_trPr().append(OxmlElement("w:tblHeader"))
                for cell, value in zip(tr.cells, row):
                    cell.text = value
                    if i == 0:
                        cell.paragraphs[0].runs[0].bold = True
    d.sections[0].footer.paragraphs[0].text = b["footer"]
    out = io.BytesIO()
    d.save(out)
    return out.getvalue()


def pdf(r, b, logo):
    from reportlab.lib import colors
    from reportlab.lib.pagesizes import A4, landscape
    from reportlab.lib.styles import ParagraphStyle
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.ttfonts import TTFont
    from reportlab.platypus import SimpleDocTemplate, Table, TableStyle, Paragraph, Spacer, Image
    root = Path(os.environ.get("KUBER_REPORT_FONT_DIR", "/usr/share/fonts/truetype/dejavu"))
    for font in {b["bodyFont"], b["headingFont"]}:
        for suffix in ("", "-Bold"):
            filename = font.replace(" ", "") + suffix + ".ttf"
            pdfmetrics.registerFont(TTFont(font + suffix, str(root / filename)))
    size = {"compact": 8, "classic": 9, "modern": 10}[b["style"]]
    def para(text, font=None, points=size, colour="#17242b", heading=False):
        style = ParagraphStyle("text", fontName=font or b["bodyFont"], fontSize=points, leading=points*1.38,
                               textColor=colors.HexColor(colour), keepWithNext=heading, spaceAfter=3)
        return Paragraph(escape(text).replace("\n", "<br/>"), style)
    out = io.BytesIO()
    wide = any(len(s["columns"]) > 5 for s in r["sections"])
    page = landscape(A4) if wide else A4
    d = SimpleDocTemplate(out, pagesize=page, leftMargin=38, rightMargin=38,
                          topMargin=40, bottomMargin=48, title=r["title"], author=r["organisation"])
    story = []
    if logo:
        w, h = logo[1]
        scale = min(100/w, 38/h)
        story += [Image(io.BytesIO(logo[0]), width=w*scale, height=h*scale), Spacer(1, 5)]
    story += [para(r["organisation"]), para(r["title"], b["headingFont"]+"-Bold", 22, b["accents"][0]),
              para(r["subtitle"]), Spacer(1, 8)]
    story += [para(n) for n in r["notes"]]
    for s in r["sections"]:
        story += [Spacer(1, 8), para(s["title"], b["headingFont"]+"-Bold", 14, b["accents"][1], True)]
        story += [para(n) for n in s["notes"]]
        if s["columns"]:
            rows = [[para(x, b["bodyFont"] + "-Bold") for x in s["columns"]]]
            rows.extend([para(x) for x in row] for row in s["rows"])
            table = Table(rows, colWidths=[(d.width-12)/len(s["columns"])] * len(s["columns"]), repeatRows=1)
            table.setStyle(TableStyle([("BACKGROUND",(0,0),(-1,0),colors.HexColor("#edf1f2")),
                                       ("LINEABOVE",(0,0),(-1,0),2,colors.HexColor(b["accents"][2])),
                                       ("VALIGN",(0,0),(-1,-1),"TOP"), ("LINEBELOW",(0,0),(-1,-1),.3,colors.lightgrey)]))
            story.append(table)
    def footer(canvas, doc):
        canvas.setFont(b["bodyFont"], 8)
        # Let long footer text wrap inside the printable area.
        label = para(b["footer"], points=8)
        _, h = label.wrap(doc.width - 48, 40)
        label.drawOn(canvas, 38, max(5, 32-h))
        canvas.drawRightString(page[0]-38, 20, str(doc.page))
    d.build(story, onFirstPage=footer, onLaterPages=footer)
    return out.getvalue()


if __name__ == "__main__":
    report = json.load(sys.stdin)
    brand = report["brand"]
    logo_image = png_image(brand["logoPng"]) if brand["logoPng"] else None
    writer = {"docx": docx, "pdf": pdf, "html": html, "md": markdown}[sys.argv[1]]
    sys.stdout.buffer.write(writer(report, brand, logo_image))
