import argparse
import subprocess
import time
import os
from minio import Minio
from minio.error import S3Error

container_name = 'helicone-minio-server'


def create_bucket_if_not_exists(minio_client, bucket_name):
    try:
        if not minio_client.bucket_exists(bucket_name):
            minio_client.make_bucket(bucket_name)
            print(f"Bucket '{bucket_name}' created successfully.")
        else:
            print(f"Bucket '{bucket_name}' already exists.")
    except S3Error as exc:
        print(f"An error occurred: {exc}")


def start_minio(args):
    print('Starting MinIO server...')
    subprocess.run([
        "docker", "run", "-d", "-p", f"127.0.0.1:{args.port}:9000", "-p", "127.0.0.1:9001:9001",
        "--name", container_name, "-e", "MINIO_ROOT_USER", "-e", "MINIO_ROOT_PASSWORD",
        "-v", f"{args.data_dir}:/data", "pgsty/minio:RELEASE.2026-08-04T00-00-00Z",
        "server", "/data", "--console-address", ":9001",
    ], env={**os.environ, "MINIO_ROOT_USER": args.access_key, "MINIO_ROOT_PASSWORD": args.secret_key}, check=True)
    time.sleep(5)  # Give MinIO some time to start

    # Initialize MinIO client
    minio_client = Minio(
        f"{args.host}:{args.port}",
        access_key=args.access_key,
        secret_key=args.secret_key,
        secure=False
    )

    create_bucket_if_not_exists(minio_client, 'request-response-storage')
    create_bucket_if_not_exists(minio_client, 'prompt-body-storage')
    create_bucket_if_not_exists(minio_client, 'hql-store')


def stop_minio(args):
    print('Stopping MinIO server...')
    subprocess.run(["docker", "stop", container_name])
    print('Removing MinIO container...')
    subprocess.run(["docker", "rm", container_name])


def main():
    parser = argparse.ArgumentParser(
        description='CLI tool to manage MinIO server')
    parser.add_argument('--start', action='store_true',
                        help='Start MinIO server')
    parser.add_argument('--stop', action='store_true',
                        help='Stop MinIO server')
    parser.add_argument('--restart', action='store_true',
                        help='Restart MinIO server')
    parser.add_argument('--host', default='localhost',
                        help='MinIO server host')
    parser.add_argument('--port', default='9000', help='MinIO server port')
    parser.add_argument('--access-key', default=os.getenv('S3_ACCESS_KEY'),
                        help='MinIO access ID (defaults to S3_ACCESS_KEY)')
    parser.add_argument('--secret-key', default=os.getenv('S3_SECRET_KEY'),
                        help='MinIO secret (prefer the S3_SECRET_KEY environment variable)')
    parser.add_argument('--data-dir', default=os.path.expanduser('~/minio-data'),
                        help='Local directory to store MinIO data')

    args = parser.parse_args()

    if args.start or args.restart:
        if not args.access_key or not args.secret_key or len(args.secret_key) < 8 or args.secret_key == "minioadmin":
            parser.error("set an installation-specific S3_ACCESS_KEY and S3_SECRET_KEY")
    if args.start:
        start_minio(args)

    elif args.restart:
        stop_minio(args)
        start_minio(args)

    elif args.stop:
        stop_minio(args)


if __name__ == '__main__':
    main()
