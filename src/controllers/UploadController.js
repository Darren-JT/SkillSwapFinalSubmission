import path from 'path';
import crypto from 'crypto';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

export class UploadController {
    constructor() {
        this.maxFileSize = 5 * 1024 * 1024;
        this.allowedTypes = ['image/jpeg', 'image/jpg', 'image/png', 'image/gif', 'image/webp'];
    }

    getSpacesConfig() {
        const bucket = process.env.SPACES_BUCKET || process.env.DO_SPACES_BUCKET;
        const region = process.env.SPACES_REGION || process.env.DO_SPACES_REGION;
        const key = process.env.SPACES_KEY || process.env.SPACES_ACCESS_KEY_ID || process.env.AWS_ACCESS_KEY_ID;
        const secret = process.env.SPACES_SECRET || process.env.SPACES_SECRET_ACCESS_KEY || process.env.AWS_SECRET_ACCESS_KEY;

        const endpoint = process.env.SPACES_ENDPOINT ||
            process.env.DO_SPACES_ENDPOINT ||
            (region ? `https://${region}.digitaloceanspaces.com` : null);

        const publicBaseUrl = process.env.SPACES_PUBLIC_BASE_URL ||
            process.env.SPACES_CDN_URL ||
            process.env.DO_SPACES_PUBLIC_BASE_URL ||
            (bucket && region ? `https://${bucket}.${region}.digitaloceanspaces.com` : null);

        if (!bucket || !endpoint || !key || !secret) {
            throw new Error(
                'DigitalOcean Spaces is not fully configured. Set SPACES_BUCKET, SPACES_REGION, SPACES_KEY, and SPACES_SECRET.'
            );
        }

        return {
            bucket,
            endpoint,
            publicBaseUrl: publicBaseUrl ? publicBaseUrl.replace(/\/+$/, '') : null,
            client: new S3Client({
                endpoint,
                forcePathStyle: false,
                region: 'us-east-1',
                credentials: {
                    accessKeyId: key,
                    secretAccessKey: secret
                }
            })
        };
    }

    async parseMultipartFormData(req) {
        return new Promise((resolve, reject) => {
            const chunks = [];
            let boundary = null;

            const contentType = req.headers['content-type'] || '';
            const boundaryMatch = contentType.match(/boundary=([^;]+)/);
            if (!boundaryMatch) {
                return reject(new Error('No boundary found in Content-Type'));
            }
            boundary = '--' + boundaryMatch[1].trim();

            req.on('data', chunk => {
                chunks.push(chunk);
            });

            req.on('end', () => {
                try {
                    const buffer = Buffer.concat(chunks);
                    const parts = buffer.toString('binary').split(boundary);
                    const fields = {};
                    let fileData = null;
                    let fileName = null;
                    let fileType = null;

                    for (const part of parts) {
                        const trimmedPart = part.trim();
                        if (!trimmedPart || trimmedPart === '--') continue;

                        const headerEnd = trimmedPart.indexOf('\r\n\r\n');
                        if (headerEnd === -1) continue;

                        const headers = trimmedPart.substring(0, headerEnd);
                        const body = trimmedPart.substring(headerEnd + 4);

                        if (headers.includes('Content-Disposition')) {
                            const nameMatch = headers.match(/name="([^"]+)"/);
                            const filenameMatch = headers.match(/filename="([^"]+)"/);
                            const contentTypeMatch = headers.match(/Content-Type:\s*([^\r\n]+)/);

                            if (nameMatch) {
                                const fieldName = nameMatch[1];

                                if (filenameMatch) {

                                    fileName = filenameMatch[1];
                                    fileType = contentTypeMatch ? contentTypeMatch[1].trim() : 'application/octet-stream';

                                    const bodyEnd = body.endsWith('\r\n') ? body.length - 2 : body.length;
                                    fileData = Buffer.from(body.substring(0, bodyEnd), 'binary');
                                } else {

                                    const bodyEnd = body.endsWith('\r\n') ? body.length - 2 : body.length;
                                    fields[fieldName] = body.substring(0, bodyEnd);
                                }
                            }
                        }
                    }

                    resolve({ fields, fileData, fileName, fileType });
                } catch (error) {
                    reject(error);
                }
            });

            req.on('error', reject);
        });
    }

    async uploadProfilePicture(req, res, router) {
        try {
            const userId = parseInt(req.userId, 10);
            if (!userId || Number.isNaN(userId)) {
                return router.sendJson(res, { error: 'Unauthorized' }, 401);
            }

            const { fileData, fileName, fileType } = await this.parseMultipartFormData(req);

            if (!fileData || !fileName) {
                return router.sendJson(res, { error: 'No file uploaded' }, 400);
            }

            if (!this.allowedTypes.includes(fileType)) {
                return router.sendJson(res, {
                    error: 'Invalid file type. Only JPEG, PNG, GIF, and WebP images are allowed.'
                }, 400);
            }

            if (fileData.length > this.maxFileSize) {
                return router.sendJson(res, {
                    error: 'File too large. Maximum size is 5MB.'
                }, 400);
            }

            const ext = path.extname(fileName).toLowerCase();
            const uniqueName = `${crypto.randomBytes(16).toString('hex')}${ext}`;
            const objectKey = `profile-pictures/${userId}/${uniqueName}`;
            const spaces = this.getSpacesConfig();

            await spaces.client.send(new PutObjectCommand({
                Bucket: spaces.bucket,
                Key: objectKey,
                Body: fileData,
                ContentType: fileType,
                ACL: 'public-read',
                CacheControl: 'public, max-age=31536000, immutable'
            }));

            const fileUrl = `${spaces.publicBaseUrl}/${objectKey}`;

            router.sendJson(res, {
                success: true,
                url: fileUrl,
                fileName: objectKey
            });
        } catch (error) {
            console.error('Error uploading file:', error);
            router.sendJson(res, { error: 'Failed to upload file' }, 500);
        }
    }
}
