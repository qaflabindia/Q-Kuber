import SwiftUI
import UIKit

/// Snap or pick a photo of a raw business document and send it for extraction (design 13.10 / `Phase 2`'s
/// `submitDocument`, unchanged) — the same route `/scan` on the web calls. The camera is used on a
/// real device; the Simulator has none, so this falls back to the photo library there (seed one
/// with `xcrun simctl addmedia` for testing).
struct ScanView: View {
    @EnvironmentObject private var api: APIClient
    @State private var showPicker = false
    @State private var pickerSource: UIImagePickerController.SourceType = .photoLibrary
    @State private var pickedImage: UIImage?
    @State private var isUploading = false
    @State private var result: String?
    @State private var error: String?

    private var cameraAvailable: Bool { UIImagePickerController.isSourceTypeAvailable(.camera) }

    var body: some View {
        NavigationStack {
            VStack(spacing: 20) {
                if let pickedImage {
                    Image(uiImage: pickedImage).resizable().scaledToFit().frame(maxHeight: 320).cornerRadius(12)
                } else {
                    ContentUnavailableView("No document selected", systemImage: "doc.text.viewfinder",
                                            description: Text("Scan or choose a photo of an invoice, receipt, payment, challan, cheque, return, or expense document."))
                }
                HStack(spacing: 12) {
                    if cameraAvailable {
                        Button { pickerSource = .camera; showPicker = true } label: { Label("Camera", systemImage: "camera") }
                            .buttonStyle(KuberPrimaryButtonStyle())
                    }
                    Button { pickerSource = .photoLibrary; showPicker = true } label: { Label("Photo library", systemImage: "photo.on.rectangle") }
                        .buttonStyle(KuberSecondaryButtonStyle())
                }
                .disabled(isUploading)
                if let pickedImage {
                    Button {
                        Task { await upload(pickedImage) }
                    } label: {
                        if isUploading { ProgressView() } else { Text("Submit for review") }
                    }
                    .buttonStyle(KuberPrimaryButtonStyle())
                    .disabled(isUploading)
                }
                if let result { Text(result).foregroundStyle(.green) }
                if let error { Text(error).foregroundStyle(.red) }
                Spacer()
            }
            .padding(20)
            .kuberGlassCard()
            .padding()
            .kuberScreen()
            .navigationTitle("Scan a document")
            .sheet(isPresented: $showPicker) {
                ImagePicker(sourceType: pickerSource) { image in
                    pickedImage = image
                    result = nil
                    error = nil
                }
            }
        }
    }

    private func upload(_ image: UIImage) async {
        guard !isUploading else { return }
        isUploading = true
        error = nil
        result = nil
        defer { isUploading = false }
        guard let jpeg = image.jpegData(compressionQuality: 0.85) else { error = "Could not encode this photo."; return }
        do {
            let r = try await api.submitDocument(base64: jpeg.base64EncodedString(), contentType: "image/jpeg", filename: "bill.jpg")
            result = r.duplicate ? "Already scanned — see it in Review." : "Sent for review (doc \(r.docId.prefix(8))\u{2026})."
            pickedImage = nil
        } catch {
            self.error = error.localizedDescription
        }
    }
}

/// `UIImagePickerController` wrapped for SwiftUI. `ScanView` is single-purpose enough that the
/// simplest picker (not `PHPickerViewController`) is the right amount of code for this slice.
private struct ImagePicker: UIViewControllerRepresentable {
    let sourceType: UIImagePickerController.SourceType
    let onPick: (UIImage) -> Void

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = sourceType
        picker.delegate = context.coordinator
        return picker
    }
    func updateUIViewController(_ uiViewController: UIImagePickerController, context: Context) {}
    func makeCoordinator() -> Coordinator { Coordinator(onPick: onPick) }

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let onPick: (UIImage) -> Void
        init(onPick: @escaping (UIImage) -> Void) { self.onPick = onPick }
        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            picker.dismiss(animated: true)
            if let image = info[.originalImage] as? UIImage { onPick(image) }
        }
        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { picker.dismiss(animated: true) }
    }
}
