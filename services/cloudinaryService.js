const cloudinary = require('cloudinary').v2;

// Cloudinary configuration is owned by storageService.js. cloudinary.v2 is a
// singleton, so configuring it here as well meant whichever module loaded last
// silently overwrote the other's credentials.
require('./storageService').configureCloudinary();

/**
 * Uploads a file buffer to Cloudinary
 * @param {Buffer} buffer - The file buffer
 * @param {string} mimeType - The mimetype of the file (e.g., 'image/png')
 * @param {string} [folder] - Destination folder (defaults to the social feed)
 * @returns {Promise<Object>} - The Cloudinary upload result
 */
const uploadToCloudinary = (buffer, mimeType, folder = 'its_social_feed') => {
    // Fail with an actionable message instead of a generic 500 when the
    // deployment has no Cloudinary credentials.
    const configured = !!(process.env.CLOUDINARY_URL ||
        (process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET));
    if (!configured) {
        const err = new Error('Image uploads are not configured on the server.');
        err.status = 503;
        return Promise.reject(err);
    }
    return new Promise((resolve, reject) => {
        let resourceType = 'auto'; // Images/video
        if (mimeType === 'application/pdf' || mimeType.includes('document')) {
            resourceType = 'raw'; // Must use raw for PDFs on free tier usually
        }

        const uploadStream = cloudinary.uploader.upload_stream(
            { 
                folder,
                resource_type: resourceType
            },
            (error, result) => {
                if (error) {
                    // Genericised: the raw provider error can echo request
                    // credentials in its payload and was returned to clients.
                    console.error("Cloudinary Upload Error:", error && error.message);
                    const err = new Error('Image upload failed. Please try again.');
                    err.status = 502;
                    return reject(err);
                }
                resolve({
                    url: result.secure_url,
                    public_id: result.public_id,
                    type: resourceType === 'raw' ? 'document' : 'image'
                });
            }
        );

        uploadStream.end(buffer);
    });
};

const deleteFromCloudinary = async (publicId, resourceType = 'image') => {
    if (!publicId) return;

    // publicId came from client-controlled post metadata, so constrain its shape
    // before it reaches the destroy API.
    if (typeof publicId !== 'string' || publicId.length > 512 || /[\u0000-\u001f]/.test(publicId)) {
        console.warn('Cloudinary delete skipped: invalid public_id');
        return;
    }

    try {
        const result = await cloudinary.uploader.destroy(publicId, { resource_type: resourceType });
        // destroy() resolves with { result: 'ok' | 'not found' } rather than
        // throwing, so the previous version reported success unconditionally.
        if (!result || result.result !== 'ok') {
            console.warn(`Cloudinary delete did not succeed for "${publicId}": ${result && result.result}`);
        }
    } catch (e) {
        console.error("Failed to delete from Cloudinary:", e && e.message);
    }
};

module.exports = {
    uploadToCloudinary,
    deleteFromCloudinary
};
